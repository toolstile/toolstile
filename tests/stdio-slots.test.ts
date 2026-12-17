import { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CLIENT_CAPABILITIES_META_KEY,
	CLIENT_INFO_META_KEY,
	PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
	closeLocalCommands,
	createMcpGateway,
	emptyRules,
	inspect,
	type LocalCommand,
	LocalCommandTransport,
	openUpstream,
	type Runtime,
	resourceAlias,
	type Upstream,
} from "../packages/gateway/src/index";
import { type Origin, origins } from "../packages/gateway/src/sessions";

let directory = "";
beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "toolstile-stdio-slots-"));
});
afterAll(async () => {
	await rm(directory, { recursive: true, force: true });
});

const sleeper = (marker = join(directory, "unused")): LocalCommand => ({
	command: process.execPath,
	args: [
		"-e",
		`require("fs").writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000)`,
	],
	env: {},
});
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const settled = async (p: Promise<unknown>, wait = 100) => {
	let done = false;
	void p.then(
		() => (done = true),
		() => (done = true),
	);
	await new Promise((r) => setTimeout(r, wait));
	return done;
};
async function fill() {
	const held = Array.from(
		{ length: 8 },
		() => new LocalCommandTransport(sleeper()),
	);
	await Promise.all(held.map((t) => t.start()));
	return held;
}
const allow =
	(role: () => void = () => {}): NonNullable<Runtime["validateCommand"]> =>
	async (_u, start) => {
		await start?.check();
		role();
		start?.spawn();
	};
const source = (command: LocalCommand): Upstream => ({
	id: "33333333-3333-3333-3333-333333333333",
	label: "Files",
	namespace: "files",
	url: "",
	transport: "stdio",
	headers: {},
	command,
	rules: [{ ...emptyRules(), full: true }],
});

it("caps at 8 slots, aborts waiters, frees after child exit and shares close()", async () => {
	const held = await fill();
	try {
		const pidFile = join(directory, "p1"),
			marker = join(directory, "ninth");
		const slow = new LocalCommandTransport(sleeper(pidFile));
		await held[0]?.close();
		await slow.start();
		await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
		const pid = Number(readFileSync(pidFile, "utf8"));

		const ninth = new LocalCommandTransport(sleeper(marker));
		const waiting = ninth.start();
		const ac = new AbortController();
		const abandoned = new LocalCommandTransport(
			sleeper(join(directory, "ab")),
			{ signal: ac.signal },
		);
		const abStart = abandoned.start();
		expect(await settled(waiting)).toBe(false);
		ac.abort();
		await expect(abStart).rejects.toThrow();

		const c1 = slow.close(),
			c2 = slow.close();
		expect(c1).toBe(c2);
		expect(await settled(waiting)).toBe(false);
		await waiting;
		expect(alive(pid)).toBe(false);
		await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
		expect(existsSync(join(directory, "ab"))).toBe(false);
		await ninth.close();
	} finally {
		await Promise.all(held.map((t) => t.close()));
	}
}, 30_000);

it("re-checks auth after queuing, cancels aborted agent/inspect requests and ignores subscriptions", async () => {
	const held = await fill();
	try {
		const m1 = join(directory, "demoted"),
			m2 = join(directory, "cancelled"),
			m3 = join(directory, "inspect");
		let operator = true;
		const rt = (up: Upstream): Runtime => ({
			connections: async () => [up],
			admit: async () => {},
			record: async () => {},
			validateDestination: async () => {},
			validateCommand: allow(() => {
				if (!operator) throw new Error("Only instance operators");
			}),
		});

		const up1 = source(sleeper(m1));
		const opening = openUpstream(
			rt(up1),
			up1,
			"tools/list",
			undefined,
			"tools",
		);
		const ac1 = new AbortController();
		const up2 = source(sleeper(m2));
		const origin = {
			active: true,
			server: { getClientCapabilities: () => ({}) },
			context: { mcpReq: { signal: ac1.signal, _meta: {} } },
		} as unknown as Origin;
		const cancelled = origins.run(origin, () =>
			openUpstream(rt(up2), up2, "tools/list", undefined, "tools"),
		);
		const ac2 = new AbortController();
		const up3 = source(sleeper(m3));
		const checking = inspect(rt(up3), up3, ac2.signal);

		expect(await settled(opening)).toBe(false);
		operator = false;
		const outcomes = Promise.allSettled([opening, cancelled, checking]);
		ac1.abort();
		ac2.abort();
		await held[0]?.close();
		const [r1, r2, r3] = await outcomes;
		expect(r1.status === "rejected" ? String(r1.reason) : "").toContain(
			"Only instance operators",
		);
		expect(r2.status).toBe("rejected");
		expect(r3.status).toBe("rejected");
		expect([m1, m2, m3].some((m) => existsSync(m))).toBe(false);
	} finally {
		await Promise.all(held.map((t) => t.close()));
	}

	// Never spawns for subscriptions/listen
	const subMarker = join(directory, "sub");
	const up = source(sleeper(subMarker));
	const gw = createMcpGateway();
	try {
		const res = await gw.handle(
			new Request("https://gateway/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"MCP-Protocol-Version": "2026-07-28",
					"Mcp-Method": "subscriptions/listen",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "subscriptions/listen",
					params: {
						notifications: {
							resourceSubscriptions: [resourceAlias(up.id, "file:///notes")],
						},
						_meta: {
							[PROTOCOL_VERSION_META_KEY]: "2026-07-28",
							[CLIENT_INFO_META_KEY]: { name: "w", version: "1" },
							[CLIENT_CAPABILITIES_META_KEY]: {},
						},
					},
				}),
			}),
			{
				sessionKey: "o:a",
				connections: async () => [up],
				admit: async () => {},
				check: async () => {},
				record: async () => {},
				validateDestination: async () => {},
				validateCommand: allow(),
			},
		);
		const reader = res.body?.getReader();
		await reader?.read().catch(() => undefined);
		await reader?.cancel().catch(() => undefined);
		expect(existsSync(subMarker)).toBe(false);
	} finally {
		await gw.close();
	}
}, 30_000);

it("keeps slot on kill EPERM, reports missing commands and rejects starts during shutdown", async () => {
	const missing = new LocalCommandTransport(
		{ command: "toolstile-command-that-does-not-exist", args: [], env: {} },
		{
			launch: async (spawn) => {
				spawn();
				await new Promise((r) => setTimeout(r, 100));
			},
		},
	);
	await expect(missing.start()).rejects.toThrow("command not found");

	const held = await fill();
	const killSpy = vi
		.spyOn(ChildProcess.prototype, "kill")
		.mockImplementation(function (this: ChildProcess) {
			this.emit(
				"error",
				Object.assign(new Error("kill EPERM"), { code: "EPERM" }),
			);
			return false;
		});
	const ninth = new LocalCommandTransport(sleeper(join(directory, "ninth-2")));
	try {
		const closing = held[0]?.close();
		const waiting = ninth.start();
		expect(await settled(waiting, 5_000)).toBe(false);
		killSpy.mockRestore();
		held[0]?.kill();
		await closing;
		await waiting;
	} finally {
		killSpy.mockRestore();
		await ninth.close();
	}

	const qMarker = join(directory, "queued");
	const queued = new LocalCommandTransport(sleeper(qMarker)).start();
	const shutdown = closeLocalCommands();
	await expect(queued).rejects.toThrow("shutting down");
	await shutdown;
	expect(existsSync(qMarker)).toBe(false);
	await expect(new LocalCommandTransport(sleeper()).start()).rejects.toThrow(
		"shutting down",
	);
	await Promise.all(held.map((t) => t.close()));
}, 30_000);
