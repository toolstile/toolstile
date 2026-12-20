import { createServer } from "node:net";

export async function reservePort() {
	const server = createServer();
	await new Promise((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	const { port } = server.address();
	await new Promise((done) => server.close(done));
	return port;
}

export async function waitUntil(check, timeoutMs, message, intervalMs = 100) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await check()) return;
		if (Date.now() >= deadline) throw new Error(message);
		await new Promise((done) => setTimeout(done, intervalMs));
	}
}

export function waitForHealth(
	origin,
	{
		timeoutMs = 30_000,
		message = "The server did not become ready",
		beforePoll,
		intervalMs = 100,
	} = {},
) {
	return waitUntil(
		async () => {
			beforePoll?.();
			return fetch(`${origin}/health`).then(
				(r) => r.ok,
				() => false,
			);
		},
		timeoutMs,
		message,
		intervalMs,
	);
}

export const cookieHeader = (response) =>
	response.headers
		.getSetCookie()
		.map((v) => v.split(";")[0])
		.join("; ");

const runtimeKeys = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LC_ALL",
	"TERM",
	"COLORTERM",
	"CI",
	"FNM_MULTISHELL_PATH",
	"FNM_DIR",
	"PNPM_HOME",
];

export function runtimeEnvironment(source = process.env) {
	return Object.fromEntries(
		runtimeKeys
			.filter((key) => source[key] !== undefined)
			.map((key) => [key, source[key]]),
	);
}
