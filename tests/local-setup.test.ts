import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, request } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import {
	createSetupAccount,
	issueSetupLink,
	offersSetupLink,
	setupLinkUsable,
} from "../apps/web/src/server/setup-link";
import { migrateDatabase, openDatabase } from "../packages/database/src/index";
import { startMessage } from "../scripts/local-commands";
import { createAccountTestDatabase } from "./helpers";

const execute = promisify(execFile);
const directories: string[] = [];
const servers: ChildProcess[] = [];

afterEach(async () => {
	for (const s of servers.splice(0)) await stop(s);
	for (const d of directories.splice(0))
		await rm(d, { recursive: true, force: true });
});

async function temporary() {
	const d = await mkdtemp(join(tmpdir(), "toolstile-setup-link-"));
	directories.push(d);
	return d;
}
async function freePort() {
	const p = createServer();
	await new Promise<void>((r) => p.listen(0, "127.0.0.1", r));
	const addr = p.address();
	if (!addr || typeof addr === "string") throw new Error("No port");
	await new Promise((r) => p.close(r));
	return addr.port;
}
async function stop(server: ChildProcess) {
	if (server.exitCode !== null || server.signalCode !== null) return;
	const exited = new Promise((r) => server.once("exit", r));
	server.kill("SIGTERM");
	const force = setTimeout(() => server.kill("SIGKILL"), 10_000);
	await exited;
	clearTimeout(force);
}
async function freshInstance() {
	const directory = await temporary();
	const { db, pool } = openDatabase(`pglite:${directory}`);
	try {
		await migrateDatabase(db, {
			migrationsFolder: "apps/web/postgres-migrations",
		});
		return { directory, token: (await issueSetupLink(pool)) ?? "" };
	} finally {
		await pool.end();
	}
}
async function start(data: string, env: Record<string, string> = {}) {
	const server = spawn(
		process.execPath,
		["scripts/local.mjs", "start", "--data-dir", data],
		{
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	servers.push(server);
	let output = "";
	server.stdout?.on("data", (c) => (output += c));
	server.stderr?.on("data", (c) => (output += c));
	const deadline = Date.now() + 60_000;
	while (!output.includes("Toolstile is running at")) {
		if (server.exitCode !== null || Date.now() > deadline)
			throw new Error(`start failed: ${output}`);
		await new Promise((r) => setTimeout(r, 100));
	}
	return { server, output };
}
const setupSignUp = (
	origin: string,
	token: string,
	email: string,
	from = origin,
) =>
	fetch(`${origin}/api/auth/sign-up/email`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: from },
		body: JSON.stringify({
			email,
			password: "setup-link-test-password",
			setupToken: token,
		}),
	});
const withHost = (origin: string, path: string, host: string) =>
	new Promise<number>((done, reject) => {
		const u = new URL(path, origin);
		request(
			{ host: u.hostname, port: u.port, path: u.pathname, headers: { host } },
			(res) => {
				res.resume();
				done(res.statusCode ?? 0);
			},
		)
			.once("error", reject)
			.end();
	});

test("setup link lifecycle, expiry, reissue, loopback check and IPv6 quoting", async () => {
	const dir = await temporary();
	const { db, pool } = openDatabase(`pglite:${dir}`);
	await migrateDatabase(db, {
		migrationsFolder: "apps/web/postgres-migrations",
	});
	try {
		const first = await issueSetupLink(pool);
		expect(first).toMatch(/^[\w-]{43}$/);
		const second = await issueSetupLink(pool);
		expect(second).not.toBe(first);
		const owner = {
			email: "owner@test.invalid",
			name: "owner",
			passwordHash: "not-a-hash",
		};
		expect(await createSetupAccount(pool, first ?? "", owner)).toBeUndefined();
		expect(await setupLinkUsable(pool, second ?? "")).toBe(true);

		const id = await createSetupAccount(pool, second ?? "", owner);
		expect(
			(
				await pool.query(
					'select u.email, p.operator from "user" u join profiles p on p."userId"=u.id where u.id=$1',
					[id],
				)
			).rows,
		).toEqual([{ email: "owner@test.invalid", operator: true }]);
		expect(
			await createSetupAccount(pool, second ?? "", {
				...owner,
				email: "b@test.invalid",
			}),
		).toBeUndefined();
		expect(await issueSetupLink(pool)).toBeUndefined();
	} finally {
		await pool.end();
	}

	expect(offersSetupLink("http://127.0.0.1:4310", "127.0.0.1")).toBe(true);
	expect(offersSetupLink("http://[::1]:4310", "::1")).toBe(true);
	expect(offersSetupLink("http://127.0.0.1:4310", "0.0.0.0")).toBe(false);
	expect(offersSetupLink("https://gateway.example.com", "127.0.0.1")).toBe(
		false,
	);
	expect(startMessage("http://[::1]:4310", "token")).toContain(
		"'http://[::1]:4310/mcp'\n",
	);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
	"invited sign-up racing setup link never gains operator access",
	async () => {
		const storage = await createAccountTestDatabase();
		const invited = await storage.pool.connect();
		try {
			const token = await issueSetupLink(storage.pool);
			await invited.query("begin");
			await invited.query(
				'insert into "user"(id,name,email) values($1,$2,$3)',
				["invited", "Invited", "owner@test.invalid"],
			);
			const setup = createSetupAccount(storage.pool, token ?? "", {
				email: "owner@test.invalid",
				name: "owner",
				passwordHash: "h",
			}).catch(() => undefined);
			await new Promise((r) => setTimeout(r, 300));
			await invited.query("commit");
			expect(await setup).toBeUndefined();
			expect(
				(
					await storage.pool.query(
						'select u.id, p.operator from "user" u left join profiles p on p."userId"=u.id',
					)
				).rows,
			).toEqual([{ id: "invited", operator: null }]);
		} finally {
			invited.release();
			await storage.close();
		}
	},
);

test("production server refuses setup link on non-loopback origin", async () => {
	const { directory, token } = await freshInstance();
	const port = await freePort();
	const base = `http://127.0.0.1:${port}`;
	const origin = "https://gateway.example.test";
	const server = spawn(
		process.execPath,
		["apps/web/.output/server/index.mjs"],
		{
			env: {
				...process.env,
				BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
				ENCRYPTION_KEY: randomBytes(32).toString("hex"),
				BETTER_AUTH_URL: origin,
				DATABASE_URL: `pglite:${directory}`,
				HOST: "127.0.0.1",
				PORT: String(port),
				NODE_ENV: "production",
				TOOLSTILE_CATALOG_FETCH: "off",
			},
			stdio: ["ignore", "ignore", "pipe"],
		},
	);
	servers.push(server);
	const deadline = Date.now() + 30_000;
	while (
		!(await fetch(`${base}/health`).then(
			(r) => r.ok,
			() => false,
		))
	) {
		if (server.exitCode !== null || Date.now() > deadline)
			throw new Error("Server not ready");
		await new Promise((r) => setTimeout(r, 100));
	}
	const res = await setupSignUp(base, token, "owner@example.com", origin);
	expect(res.status).toBe(403);
	expect((await res.json()).code).toBe("SETUP_LINK_UNAVAILABLE");
}, 60_000);

test("local start prints setup link, enforces Host/Origin, creates operator once and hides link afterwards", async () => {
	const data = join(await temporary(), "instance");
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	await execute(process.execPath, [
		"scripts/local.mjs",
		"init",
		"--port",
		String(port),
		"--data-dir",
		data,
	]);
	const link = (out: string) =>
		out.match(/\/auth\/setup#([\w-]+)\n/)?.[1] ?? "";

	const first = await start(data, { NITRO_PORT: String(await freePort()) });
	expect(first.output).toContain(`Toolstile is running at ${origin}`);
	expect(await withHost(origin, "/auth/setup", `rebound.example:${port}`)).toBe(
		421,
	);
	expect(await withHost(origin, "/health", "container:3000")).toBe(200);
	expect(
		(
			await setupSignUp(
				origin,
				link(first.output),
				"owner@example.com",
				"http://rebound.example",
			)
		).status,
	).toBe(403);
	await stop(first.server);

	const second = await start(data);
	expect(link(second.output)).not.toBe(link(first.output));
	expect(
		(await setupSignUp(origin, link(first.output), "owner@example.com")).status,
	).toBe(403);
	const created = await setupSignUp(
		origin,
		link(second.output),
		"Owner@Example.com",
	);
	expect(created.status).toBe(200);
	expect(created.headers.getSetCookie().join(";")).toContain("session_token=");
	expect(
		(await setupSignUp(origin, link(second.output), "second@example.com"))
			.status,
	).toBe(403);
	await stop(second.server);

	const third = await start(data);
	expect(third.output).not.toContain("Finish setup");
}, 180_000);

test("local start reaches its own server directly when a proxy is configured", async () => {
	const proxied: (string | undefined)[] = [];
	const proxy = createHttpServer((req, res) => {
		proxied.push(req.url);
		res.writeHead(502).end();
	});
	await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
	try {
		const data = join(await temporary(), "instance");
		const port = await freePort();
		await execute(process.execPath, [
			"scripts/local.mjs",
			"init",
			"--port",
			String(port),
			"--data-dir",
			data,
		]);
		const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
		const { output } = await start(data, {
			HTTP_PROXY: url,
			http_proxy: url,
			NO_PROXY: "",
			no_proxy: "",
			// Node.js reads the proxy variables only when asked to; Bun always does.
			NODE_USE_ENV_PROXY: "1",
		});
		expect(output).toMatch(/\/auth\/setup#[\w-]{43}\n/);
		expect(proxied).toEqual([]);
	} finally {
		proxy.close();
	}
}, 90_000);

test.each([
	{ signal: "SIGTERM", replies: false },
	{ signal: "SIGINT", replies: true },
] as const)(
	"$signal ends a local start that is still waiting for its address (answered while stopping: $replies)",
	async ({ signal, replies }) => {
		// The instance's origin leads here instead of to the server, so start keeps waiting.
		let stopping = false;
		let release = () => {};
		const held = new Promise<void>((done) => (release = done));
		let asked = () => {};
		const waiting = new Promise<void>((done) => (asked = done));
		const address = createHttpServer(async (_req, res) => {
			asked();
			if (!stopping) await held;
			res.end();
		});
		await new Promise<void>((done) => address.listen(0, "127.0.0.1", done));
		try {
			const data = join(await temporary(), "instance");
			const port = await freePort();
			await execute(process.execPath, [
				"scripts/local.mjs",
				"init",
				"--origin",
				`http://127.0.0.1:${(address.address() as AddressInfo).port}`,
				"--port",
				String(port),
				"--data-dir",
				data,
			]);
			const server = spawn(
				process.execPath,
				["scripts/local.mjs", "start", "--data-dir", data],
				{ env: process.env, stdio: ["ignore", "pipe", "pipe"] },
			);
			servers.push(server);
			let output = "";
			server.stdout?.on("data", (chunk) => (output += chunk));
			server.stderr?.on("data", (chunk) => (output += chunk));
			const exited = new Promise<number | null>((done) =>
				server.once("exit", (code) => done(code)),
			);
			await waiting;
			server.kill(signal);
			const force = setTimeout(() => server.kill("SIGKILL"), 10_000);
			if (replies) {
				// The server says it is stopping once it has seen the signal.
				while (
					!output.includes("Stopping server") &&
					server.exitCode === null &&
					server.signalCode === null
				)
					await new Promise((done) => setTimeout(done, 10));
				stopping = true;
				release();
			}
			const code = await exited;
			clearTimeout(force);
			expect({ code, output }).toEqual({
				code: 0,
				output: expect.not.stringContaining("Toolstile is running"),
			});
		} finally {
			address.closeAllConnections();
			address.close();
		}
	},
	60_000,
);
