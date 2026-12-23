import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createAuth } from "../packages/auth/src/index";
import {
	authSchema,
	migrateDatabase,
	openDatabase,
} from "../packages/database/src/index";
import { apiClient, defined, extractCookie, TEST_PASSWORD } from "./helpers";

const email = "shutdown@test.invalid";
const secret = randomBytes(32).toString("hex");
const encryptionKey = randomBytes(32).toString("hex");
const servers = new Set<ChildProcess>();
let directory = "";

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "toolstile-shutdown-"));
	const { db, pool } = openDatabase(`pglite:${join(directory, "template")}`);
	try {
		await migrateDatabase(db, {
			migrationsFolder: "apps/web/postgres-migrations",
		});
		await createAuth({
			database: db,
			schema: authSchema,
			baseURL: "http://127.0.0.1",
			secret,
			canRegister: async () => true,
		}).api.signUpEmail({
			body: { name: "Shutdown", email, password: TEST_PASSWORD },
		});
	} finally {
		await pool.end();
	}
});
afterAll(async () => {
	for (const server of servers) server.kill("SIGKILL");
	if (directory) await rm(directory, { recursive: true, force: true });
});

async function freePort() {
	const probe = createServer();
	await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
	const address = probe.address();
	if (!address || typeof address === "string") throw new Error("No port");
	await new Promise((done) => probe.close(done));
	return address.port;
}

/** Starts the production server on its own copy of the database. CI and TEST come only
 * from `extra`: CI runners set the first and Vitest sets the second. */
async function start(name: string, extra: Record<string, string>) {
	const database = join(directory, name);
	await cp(join(directory, "template"), database, { recursive: true });
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const { CI: _ci, TEST: _test, ...inherited } = process.env;
	const server = spawn(
		process.execPath,
		[resolve("apps/web/.output/server/index.mjs")],
		{
			cwd: directory,
			env: {
				...inherited,
				DATABASE_URL: `pglite:${database}`,
				BETTER_AUTH_URL: origin,
				BETTER_AUTH_SECRET: secret,
				ENCRYPTION_KEY: encryptionKey,
				HOST: "127.0.0.1",
				PORT: String(port),
				TOOLSTILE_CATALOG_FETCH: "off",
				NODE_ENV: "production",
				...extra,
			},
			stdio: ["ignore", "ignore", "pipe"],
		},
	);
	servers.add(server);
	let errors = "";
	server.stderr?.on("data", (chunk) => {
		errors += String(chunk);
	});
	const exited = new Promise<number | null>((done) =>
		server.once("exit", (code) => {
			servers.delete(server);
			done(code);
		}),
	);
	const deadline = Date.now() + 30_000;
	while (
		!(await fetch(`${origin}/health`).then(
			(response) => response.ok,
			() => false,
		))
	) {
		if (server.exitCode !== null || Date.now() > deadline)
			throw new Error(`Not ready: ${errors}`);
		await new Promise((done) => setTimeout(done, 50));
	}
	return { server, origin, exited, owner: `${database}.owner` };
}

/** Opens a session's event stream, which stays open until the server closes it. */
async function openStream(origin: string) {
	const signIn = await fetch(`${origin}/api/auth/sign-in/email`, {
		method: "POST",
		headers: { Origin: origin, "Content-Type": "application/json" },
		body: JSON.stringify({ email, password: TEST_PASSWORD }),
	});
	expect(signIn.status).toBe(200);
	const api = apiClient(origin, extractCookie(signIn));
	const device = await api.addDevice({ label: "Laptop" });
	const agent = await api.addAgent({
		label: "Editor",
		deviceId: device.id,
		expiresInDays: 1,
	});
	const headers = {
		Authorization: `Bearer ${agent.token}`,
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": "2025-03-26",
	};
	const initialized = await fetch(`${origin}/mcp`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "shutdown", version: "1" },
			},
		}),
	});
	await initialized.text();
	const session = initialized.headers.get("mcp-session-id");
	if (!session) throw new Error("No session");
	const open = () =>
		fetch(`${origin}/mcp`, {
			headers: { ...headers, "Mcp-Session-Id": session },
		});
	// The response starts with the first keepalive, 15 seconds in. A session has one
	// stream, so the server refusing one of two requests shows that the other is open.
	const requests = [open(), open()];
	const refused = await Promise.race(
		requests.map(async (request, index) => ({
			index,
			status: (await request).status,
		})),
	);
	expect(refused.status).toBe(409);
	return {
		ended: defined(requests[1 - refused.index])
			.then((response) => response.text())
			.then(
				() => true,
				() => false,
			),
	};
}

const environments: Record<string, string>[] = [{}, { CI: "1" }, { TEST: "1" }];

test.each([
	{ signal: "SIGTERM", stream: true },
	{ signal: "SIGINT", stream: false },
] as const)(
	"$signal closes the server and its database whether or not CI or TEST is set (open stream: $stream)",
	async ({ signal, stream }) => {
		const results = await Promise.all(
			environments.map(async (extra, index) => {
				const running = await start(`${signal}-${index}`, extra);
				expect(existsSync(running.owner)).toBe(true);
				const open = stream ? await openStream(running.origin) : undefined;
				running.server.kill(signal);
				// Well before the 25-second deadline, which exits without closing anything.
				const force = setTimeout(() => running.server.kill("SIGKILL"), 15_000);
				const code = await running.exited;
				clearTimeout(force);
				return {
					extra,
					code,
					owned: existsSync(running.owner),
					ended: await open?.ended,
				};
			}),
		);
		expect(results).toEqual(
			environments.map((extra) => ({
				extra,
				code: 0,
				owned: false,
				ended: stream ? true : undefined,
			})),
		);
	},
	90_000,
);
