import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	reservePort,
	runtimeEnvironment,
	waitForHealth,
	waitUntil,
} from "./test-helpers.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const directory = mkdtempSync(join(tmpdir(), "toolstile-postgres-test-"));
const port = await reservePort();
const origin = `http://127.0.0.1:${port}`;
const environment = {
	...runtimeEnvironment(),
	BETTER_AUTH_URL: origin,
	BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
	ENCRYPTION_KEY: randomBytes(32).toString("hex"),
	TOOLSTILE_CATALOG_FETCH: "off",
	HOST: "127.0.0.1",
	PORT: String(port),
	NODE_ENV: "test",
	TEST_BASE_URL: origin,
};
const container = `toolstile-core-test-${process.pid}`;
// Started with Bun (`vp run test:local`), migrations, the server and Vitest run on Bun,
// the production runtime, and never read a dotenv; started with Node.js, they run on it.
const bun = process.versions.bun ? ["--no-env-file"] : undefined;
let server;
// The failures the suite provokes are logged by the server; show its log only if the run fails.
const serverLog = [];
let passed = false;
let databaseContainer;
// Interrupts stop the running step; the finally block still removes the fixture.
const children = new Set();
let interrupted;
for (const signal of ["SIGINT", "SIGTERM"])
	process.on(signal, () => {
		interrupted = signal;
		for (const child of children) child.kill(signal);
		server?.kill("SIGTERM");
	});
function checkInterrupted() {
	if (interrupted)
		throw new Error(`Postgres check interrupted (${interrupted})`);
}
// An optional run label lets a calling harness remove the container after a hard kill.
const runLabel = /^[a-z0-9-]{8,64}$/.test(process.env.TOOLSTILE_CI_RUN ?? "")
	? ["--label", `toolstile.ci-run=${process.env.TOOLSTILE_CI_RUN}`]
	: [];

try {
	execFileSync(
		"docker",
		[
			"run",
			"--detach",
			"--name",
			container,
			...runLabel,
			"--env",
			"POSTGRES_PASSWORD=fixture",
			"--publish",
			"127.0.0.1::5432",
			"postgres:17.6-alpine",
		],
		{ stdio: "pipe" },
	);
	databaseContainer = true;
	const published = execFileSync("docker", ["port", container, "5432/tcp"], {
		encoding: "utf8",
	}).trim();
	const databaseUrl = `postgresql://postgres:fixture@127.0.0.1:${published.split(":").at(-1)}/postgres`;
	environment.DATABASE_URL = databaseUrl;
	environment.TEST_DATABASE_URL = databaseUrl;
	await waitUntil(
		() => {
			checkInterrupted();
			try {
				// Over TCP: the image's temporary initialization server listens only on
				// the socket, so a socket check can pass just before it restarts.
				execFileSync(
					"docker",
					[
						"exec",
						container,
						"pg_isready",
						"-h",
						"127.0.0.1",
						"-U",
						"postgres",
					],
					{
						stdio: "pipe",
					},
				);
				return true;
			} catch {
				return false;
			}
		},
		30_000,
		"Postgres fixture not ready",
	);
	// Competing migrators and repeat application exercise the actual file locking/journal.
	// The fixture passes DATABASE_URL itself, so it runs the script without
	// db:migrate's optional .env, which Node reports as missing on every run.
	const migrate = () =>
		bun
			? run(process.execPath, [...bun, "scripts/migrate.ts"], "apps/web")
			: run("vp", ["exec", "tsx", "scripts/migrate.ts"], "apps/web");
	const migrations = await Promise.allSettled([migrate(), migrate()]);
	for (const result of migrations)
		if (result.status === "rejected") throw result.reason;
	await migrate();
	// A server deployment refuses private networks until an operator allows them; the suite's
	// upstream fixtures listen on loopback, so this instance allows them from the start.
	execFileSync(
		"docker",
		[
			"exec",
			container,
			"psql",
			"-h",
			"127.0.0.1",
			"-U",
			"postgres",
			"-v",
			"ON_ERROR_STOP=1",
			"-c",
			`insert into instance_settings(id,"allowPrivateNetwork") values('instance',true) on conflict(id) do update set "allowPrivateNetwork"=true`,
		],
		{ stdio: "pipe" },
	);
	if (!process.argv.includes("--migrations-only")) {
		const entry = resolve("apps/web/.output/server/index.mjs");
		if (!existsSync(entry))
			throw new Error("Run vp run build before the Postgres HTTP suite");
		// The container runs the server on Bun with --smol, so the fixture does too.
		server = spawn(
			process.execPath,
			bun ? [...bun, "--smol", entry] : [entry],
			{
				env: environment,
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		server.stderr.on("data", (chunk) => serverLog.push(chunk));
		await waitForHealth(origin, {
			timeoutMs: 15_000,
			message: "Postgres HTTP fixture did not become ready",
			beforePoll: () => {
				checkInterrupted();
				if (server.exitCode !== null)
					throw new Error("Postgres HTTP fixture exited before readiness");
			},
		});
		console.log(`Disposable Postgres HTTP fixture: ${origin}`);
		const report = join(directory, "tests.json");
		const vitest = [
			"run",
			...process.argv.slice(2),
			"--reporter=default",
			"--reporter=json",
			`--outputFile=${report}`,
		];
		await (bun
			? run(process.execPath, [
					...bun,
					"node_modules/vitest/vitest.mjs",
					...vitest,
				])
			: run("vp", ["exec", "vitest", ...vitest]));
		const result = JSON.parse(readFileSync(report, "utf8"));
		if (
			!result.numTotalTests ||
			result.numPendingTests ||
			result.numTodoTests ||
			result.numFailedTests
		)
			throw new Error(
				"Postgres acceptance requires a nonempty suite without failures, skips or todos",
			);
	}
	passed = true;
} finally {
	if (!passed && serverLog.length) {
		process.stderr.write("HTTP fixture server log:\n");
		process.stderr.write(Buffer.concat(serverLog));
	}
	if (server && server.exitCode === null) {
		const exited = new Promise((done) => server.once("exit", done));
		server.kill("SIGTERM");
		const force = setTimeout(() => server.kill("SIGKILL"), 5_000);
		await exited;
		clearTimeout(force);
	}
	if (databaseContainer)
		execFileSync("docker", ["rm", "--force", container], { stdio: "pipe" });
	rmSync(directory, { recursive: true, force: true });
}
function run(command, args, cwd) {
	return new Promise((done, reject) => {
		checkInterrupted();
		const child = spawn(command, args, {
			cwd,
			env: environment,
			stdio: "inherit",
		});
		children.add(child);
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			children.delete(child);
			code === 0
				? done()
				: reject(new Error(`Postgres check failed (${signal ?? code})`));
		});
	});
}
