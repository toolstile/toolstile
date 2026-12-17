import { describe, expect, it, vi } from "vitest";
import {
	detectConnection,
	emptyRules,
	invoke,
	openUpstream,
	type Runtime,
	type Upstream,
} from "../packages/gateway/src/index";
import { defined } from "./assertions";
import { sessionFixture as fixture } from "./helpers";

const mkUpstream = (): Upstream => ({
	id: "a",
	label: "Stateful",
	url: "https://fixture/mcp",
	transport: "http",
	headers: {},
	rules: [{ ...emptyRules(), full: true }],
});

describe("upstream session cleanup", () => {
	it.each(["invoke", "failed invoke", "direct client", "probe"] as const)(
		"terminates stateful HTTP session after %s",
		async (path) => {
			const f = fixture(),
				up = mkUpstream();
			const runtime: Runtime = {
				connections: async () => [up],
				admit: async () => {},
				record: async () => {},
				validateDestination: async () => {},
				fetch: f.request,
			};
			let sessionId: string | undefined;
			const work = async (c: Awaited<ReturnType<typeof openUpstream>>) => {
				await c.listResources();
				sessionId = f.upstreams.find((e) => e.transport.sessionId)?.transport
					.sessionId;
				if (path === "failed invoke") throw new Error("work failed");
			};
			try {
				if (path === "probe") {
					const send: typeof fetch = async (i, init) => {
						const r = await f.request(i, init);
						sessionId ??= r.headers.get("mcp-session-id") ?? undefined;
						return r;
					};
					expect(
						(await detectConnection({ url: up.url, fetch: send })).status,
					).toBe("reachable");
				} else if (path === "direct client") {
					const c = await openUpstream(
						runtime,
						up,
						"resources/list",
						undefined,
						"resources",
					);
					try {
						await work(c);
					} finally {
						await c.close();
					}
				} else {
					const res = invoke(
						runtime,
						up,
						"resources/list",
						undefined,
						work,
						"resources",
					);
					if (path === "failed invoke")
						await expect(res).rejects.toThrow("work failed");
					else await res;
				}
				expect(f.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
				const res = await f.request(up.url, {
					method: "POST",
					headers: {
						"mcp-session-id": defined(sessionId),
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 42,
						method: "resources/list",
					}),
				});
				expect(res.status).toBe(404);
				await res.body?.cancel();
			} finally {
				await f.close();
			}
		},
	);

	it.each([404, 405, "network", "timeout"] as const)(
		"tolerates termination failure %s and bounds cleanup",
		async (failure) => {
			const f = fixture(),
				up = mkUpstream();
			let deletes = 0,
				aborted = false;
			const runtime: Runtime = {
				connections: async () => [up],
				admit: async () => {},
				record: async () => {},
				validateDestination: async () => {},
				fetch: async (i, init) => {
					if (init?.method !== "DELETE") return f.request(i, init);
					deletes++;
					if (failure === "network") throw new Error("network unavailable");
					if (failure === "timeout")
						return new Promise<Response>((_, rej) => {
							const a = () => {
								aborted = true;
								rej(new Error("aborted"));
							};
							init.signal?.addEventListener("abort", a, { once: true });
							if (init.signal?.aborted) a();
						});
					return new Response(null, { status: failure });
				},
			};
			try {
				await expect(
					invoke(
						runtime,
						up,
						"resources/list",
						undefined,
						(c) => c.listResources(),
						"resources",
					),
				).resolves.toHaveProperty("resources");
				expect(deletes).toBe(1);
				if (failure === "timeout")
					await vi.waitFor(() => expect(aborted).toBe(true));
			} finally {
				await f.close();
			}
		},
	);
});
