import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../packages/auth/src/index";
import {
	authSchema,
	migrateDatabase,
	openDatabase,
} from "../packages/database/src/index";
import { apiClient, extractCookie } from "./helpers";

const script = resolve("tests/fixtures/stdio-server.mjs");
const password = "Local-command-test-password-12345";

async function freePort() {
	const r = createServer();
	await new Promise<void>((done) => r.listen(0, "127.0.0.1", done));
	const addr = r.address();
	if (!addr || typeof addr === "string") throw new Error("No port");
	await new Promise<void>((done, rej) => r.close((e) => (e ? rej(e) : done())));
	return addr.port;
}
async function stop(server: ChildProcess) {
	if (server.exitCode !== null) return;
	const exited = new Promise<void>((done) => server.once("exit", () => done()));
	server.kill("SIGTERM");
	const force = setTimeout(() => server.kill("SIGKILL"), 10_000);
	try {
		await exited;
	} finally {
		clearTimeout(force);
	}
}

describe("local commands in local mode", () => {
	let directory = "",
		origin = "",
		databaseUrl = "";
	let server: ChildProcess | undefined;
	const secret = randomBytes(32).toString("hex"),
		encryptionKey = randomBytes(32).toString("hex");
	const cookies: Record<"operator" | "member", string> = {
		operator: "",
		member: "",
	};

	async function start(stdio: "on" | "off") {
		let errors = "";
		const port = await freePort();
		origin = `http://127.0.0.1:${port}`;
		server = spawn(
			process.execPath,
			[resolve("apps/web/.output/server/index.mjs")],
			{
				cwd: directory,
				env: {
					...process.env,
					DATABASE_URL: databaseUrl,
					BETTER_AUTH_URL: origin,
					BETTER_AUTH_SECRET: secret,
					ENCRYPTION_KEY: encryptionKey,
					HOST: "127.0.0.1",
					PORT: String(port),
					TOOLSTILE_CATALOG_FETCH: "off",
					TOOLSTILE_STDIO: stdio,
					NODE_ENV: "production",
				},
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		server.stderr?.on("data", (c) => {
			errors += String(c);
		});
		const deadline = Date.now() + 15_000;
		for (;;) {
			if (server.exitCode !== null) throw new Error(`Exited: ${errors}`);
			if (
				await fetch(`${origin}/health`).then(
					(r) => r.ok,
					() => false,
				)
			)
				break;
			if (Date.now() > deadline) throw new Error(`Not ready: ${errors}`);
			await new Promise((r) => setTimeout(r, 50));
		}
		for (const who of ["operator", "member"] as const) {
			const res = await fetch(`${origin}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { Origin: origin, "Content-Type": "application/json" },
				body: JSON.stringify({ email: `${who}@test.invalid`, password }),
			});
			expect(res.status).toBe(200);
			cookies[who] = extractCookie(res);
		}
	}
	const api = (who: "operator" | "member") => apiClient(origin, cookies[who]);
	async function addLocalCommand(
		who: "operator" | "member",
		input: Record<string, unknown>,
	) {
		const res = await fetch(`${origin}/api/rpc/addLocalCommand`, {
			method: "POST",
			headers: {
				cookie: cookies[who],
				origin,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ json: input }),
		});
		const body = (await res.json()) as {
			json: { id: string; label: string; message?: string };
		};
		return { status: res.status, body: body.json };
	}

	beforeAll(async () => {
		directory = await mkdtemp(join(tmpdir(), "toolstile-local-commands-"));
		databaseUrl = `pglite:${join(directory, "database")}`;
		const db = openDatabase(databaseUrl);
		try {
			await migrateDatabase(db.db, {
				migrationsFolder: "apps/web/postgres-migrations",
			});
			const auth = createAuth({
				database: db.db,
				schema: authSchema,
				baseURL: "http://127.0.0.1",
				secret,
				canRegister: async () => true,
			});
			for (const who of ["operator", "member"])
				await auth.api.signUpEmail({
					body: { name: who, email: `${who}@test.invalid`, password },
				});
			await db.pool.query(
				`insert into profiles("userId",operator) select id, email='operator@test.invalid' from "user"`,
			);
		} finally {
			await db.pool.end();
		}
		await start("on");
	}, 60_000);
	afterAll(async () => {
		if (server) await stop(server);
		if (directory) await rm(directory, { recursive: true, force: true });
	});

	it("restricts local commands to operators, redacts env values, serves agent tools and respects TOOLSTILE_STDIO=off", async () => {
		const marker = join(directory, "member-ran");
		const refused = await addLocalCommand("member", {
			command: process.execPath,
			args: [
				"-e",
				`require("fs").writeFileSync(${JSON.stringify(marker)},"x")`,
			],
		});
		expect(refused.status).toBe(403);
		expect(existsSync(marker)).toBe(false);
		expect((await api("member").snapshot()).localCommands).toBe(false);
		expect((await api("operator").snapshot()).localCommands).toBe(true);

		expect(
			(
				await addLocalCommand("operator", {
					command: process.execPath,
					args: [script, "--fail"],
				})
			).status,
		).toBe(424);
		const added = await addLocalCommand("operator", {
			command: process.execPath,
			args: [script],
			label: "Local files",
			env: { FIXTURE_TOKEN: "stored-secret" },
		});
		expect(added.status).toBe(200);
		const snap = await api("operator").snapshot();
		expect(snap.connections.find((c) => c.id === added.body.id)).toMatchObject({
			transport: "stdio",
			environment: ["FIXTURE_TOKEN"],
		});
		expect(JSON.stringify(snap)).not.toContain("stored-secret");
		await expect(
			api("operator").verify({ id: added.body.id }),
		).resolves.toMatchObject({
			tools: ["echo", "environment", "hang", "create_issue"],
		});

		const dev = await api("operator").addDevice({ label: "Laptop" });
		const ag = await api("operator").addAgent({
			label: "Editor",
			deviceId: dev.id,
			expiresInDays: 1,
		});
		await api("operator").saveGrant({
			from: { agentId: ag.id, connectionId: added.body.id, version: null },
			rules: {
				full: false,
				allow: { tools: ["echo"], resources: [], prompts: [] },
				block: { tools: [], resources: [], prompts: [] },
			},
		});

		const callTools = async () => {
			const c = new Client({ name: "agent", version: "1" });
			await c.connect(
				new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
					requestInit: { headers: { Authorization: `Bearer ${ag.token}` } },
				}),
			);
			try {
				const names = (await c.listTools()).tools
					.map((t) => t.name)
					.filter((n) => n.includes("__"));
				const result = names.length
					? await c.callTool({ name: names[0], arguments: { text: "hello" } })
					: undefined;
				return { names, result };
			} finally {
				await c.close();
			}
		};
		const on = await callTools();
		expect(on.names).toEqual(["local_files__echo"]);
		expect(on.result?.content).toEqual([
			{
				type: "text",
				text: expect.stringMatching(/^echo \d+: \{"text":"hello"\}$/),
			},
		]);

		if (server) await stop(server);
		await start("off");
		expect((await api("operator").snapshot()).localCommands).toBe(false);
		expect(
			(
				await addLocalCommand("operator", {
					command: process.execPath,
					args: [script],
				})
			).status,
		).toBe(403);
		expect((await callTools()).names).toEqual([]);
		await expect(api("operator").verify({ id: added.body.id })).rejects.toThrow(
			"Local commands are turned off",
		);
	}, 60_000);
});
