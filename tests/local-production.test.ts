import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { createAuth } from "../packages/auth/src/index";
import {
	authSchema,
	migrateDatabase,
	openDatabase,
} from "../packages/database/src/index";

async function stop(server: ChildProcess) {
	if (server.exitCode !== null) return;
	const exited = new Promise<void>((r) => server.once("exit", () => r()));
	server.kill("SIGTERM");
	const force = setTimeout(() => server.kill("SIGKILL"), 10_000);
	try {
		await exited;
	} finally {
		clearTimeout(force);
	}
}

test("standalone production output opens persistent PGlite and authenticates after restart", async () => {
	const dir = await mkdtemp(join(tmpdir(), "toolstile-pglite-production-"));
	let server: ChildProcess | undefined;
	try {
		await cp(resolve("apps/web/.output"), join(dir, ".output"), {
			recursive: true,
		});
		const r = createServer();
		await new Promise<void>((done) => r.listen(0, "127.0.0.1", done));
		const port = (r.address() as { port: number }).port;
		await new Promise<void>((done, rej) =>
			r.close((e) => (e ? rej(e) : done())),
		);
		const origin = `http://127.0.0.1:${port}`,
			secret = randomBytes(32).toString("hex"),
			encryptionKey = randomBytes(32).toString("hex"),
			databaseUrl = `pglite:${join(dir, "database")}`;

		const db = openDatabase(databaseUrl);
		try {
			await migrateDatabase(db.db, {
				migrationsFolder: "apps/web/postgres-migrations",
			});
			const auth = createAuth({
				database: db.db,
				schema: authSchema,
				baseURL: origin,
				secret,
				canRegister: async () => true,
			});
			await auth.api.signUpEmail({
				body: {
					name: "Persisted",
					email: "persisted@test.invalid",
					password: "persistent-production-password",
				},
			});
		} finally {
			await db.pool.end();
		}

		for (let i = 0; i < 2; i++) {
			let errors = "";
			server = spawn(
				process.execPath,
				[join(dir, ".output/server/index.mjs")],
				{
					cwd: dir,
					env: {
						...process.env,
						DATABASE_URL: databaseUrl,
						BETTER_AUTH_URL: origin,
						BETTER_AUTH_SECRET: secret,
						ENCRYPTION_KEY: encryptionKey,
						HOST: "127.0.0.1",
						PORT: String(port),
						TOOLSTILE_CATALOG_FETCH: "off",
						NODE_ENV: "production",
					},
					stdio: ["ignore", "ignore", "pipe"],
				},
			);
			server.stderr?.on("data", (c) => {
				errors += String(c);
			});
			const deadline = Date.now() + 15000;
			while (
				!(await fetch(`${origin}/health`).then(
					(res) => res.ok,
					() => false,
				))
			) {
				if (server.exitCode !== null || Date.now() > deadline)
					throw new Error(`Not ready: ${errors}`);
				await new Promise((done) => setTimeout(done, 50));
			}
			const res = await fetch(`${origin}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { Origin: origin, "Content-Type": "application/json" },
				body: JSON.stringify({
					email: "persisted@test.invalid",
					password: "persistent-production-password",
				}),
			});
			expect(res.status).toBe(200);
			expect((await res.json()).user.email).toBe("persisted@test.invalid");
			await stop(server);
			server = undefined;
		}
	} finally {
		if (server) await stop(server);
		await rm(dir, { recursive: true, force: true });
	}
}, 120_000);
