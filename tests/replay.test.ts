import { describe, expect, it, vi } from "vitest";
import {
	alias,
	createMcpGateway,
	emptyRules,
	type Operation,
	type Runtime,
	resourceAlias,
} from "../packages/gateway/src/index";
import { serveFixture, subscriptionFixture } from "./helpers";

type Frame = {
	id?: string;
	data:
		| { method?: string; params?: { uri?: string }; result?: unknown }
		| undefined;
};
function sse(response: Response) {
	if (!response.body) throw new Error("SSE response body missing");
	const reader = response.body.getReader(),
		dec = new TextDecoder();
	let pending = "";
	return {
		async next(): Promise<Frame> {
			for (;;) {
				const end = pending.indexOf("\n\n");
				if (end >= 0) {
					const frame = pending.slice(0, end);
					pending = pending.slice(end + 2);
					if (!frame.includes("data:")) continue;
					const data = /^data: *(.*)$/m.exec(frame)?.[1];
					return {
						id: /^id: (.+)$/m.exec(frame)?.[1],
						data: data ? JSON.parse(data) : undefined,
					};
				}
				const next = await reader.read();
				if (next.done) throw new Error("Stream ended");
				pending += dec.decode(next.value, { stream: true });
			}
		},
		close: async () => {
			await reader.cancel();
			reader.releaseLock();
		},
	};
}

async function setup(
	options: Parameters<typeof createMcpGateway>[0] = {},
	legacySse = false,
) {
	const fixture = await subscriptionFixture(legacySse),
		rules = emptyRules();
	rules.full = true;
	let identity = "one",
		allowed = true,
		rpcId = 0;
	const operations: Operation[] = [];
	const runtime: Runtime = {
		sessionKey: "owner:agent",
		connections: async () => [
			{
				id: "a",
				identityKey: identity,
				label: "Fixture",
				url: fixture.url,
				transport: legacySse ? "sse" : "http",
				headers: {},
				rules: [rules],
			},
		],
		check: async () => {
			if (!allowed) throw new Error("Revoked");
		},
		admit: async (op) => {
			if (!allowed) throw new Error("Revoked");
			operations.push(op);
		},
		record: async () => {},
		validateDestination: async () => {},
	};
	const gateway = createMcpGateway(options);
	const http = await serveFixture((i, init) =>
		gateway.handle(new Request(i, init), runtime),
	);
	const post = (
		method: string,
		params: Record<string, unknown>,
		session?: string,
	) =>
		fetch(http.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2025-11-25",
				...(session ? { "mcp-session-id": session } : {}),
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
		});
	const initialize = async () => {
		const res = await post("initialize", {
			protocolVersion: "2025-11-25",
			capabilities: { roots: {} },
			clientInfo: { name: "legacy", version: "1" },
		});
		const session = res.headers.get("mcp-session-id");
		if (!session) throw new Error("Session missing");
		await res.text();
		return session;
	};
	const get = (session: string, cursor?: string) =>
		fetch(http.url, {
			headers: {
				Accept: "text/event-stream",
				"MCP-Protocol-Version": "2025-11-25",
				"mcp-session-id": session,
				...(cursor ? { "Last-Event-ID": cursor } : {}),
			},
		});
	return {
		fixture,
		gateway,
		rules,
		operations,
		post,
		get,
		initialize,
		changeIdentity: () => {
			identity = "two";
		},
		deny: () => {
			allowed = false;
		},
		close: async () => {
			await gateway.close();
			await fixture.close();
			await http.close();
		},
	};
}
const uri = resourceAlias("a", "docs://one");

describe("legacy authenticated session replay over HTTP", () => {
	it("replays missed resource updates, live events, and completed tool calls without re-executing", async () => {
		const s = await setup();
		let stream: ReturnType<typeof sse> | undefined;
		try {
			const session = await s.initialize();
			expect(
				await (await s.post("resources/subscribe", { uri }, session)).text(),
			).toContain('"result"');
			stream = sse(await s.get(session));
			await s.fixture.publish({ kind: "resource_updated", uri: "docs://one" });
			const first = await stream.next();
			expect(first.data?.params?.uri).toBe(uri);
			await stream.close();
			stream = undefined;
			await s.fixture.publish({ kind: "resource_updated", uri: "docs://one" });
			const res = await vi.waitFor(async () => {
				const r = await s.get(session, first.id);
				if (r.status === 409) throw new Error("still detaching");
				expect(r.status).toBe(200);
				return r;
			});
			stream = sse(res);
			expect((await stream.next()).data?.params?.uri).toBe(uri);
			await s.fixture.publish({ kind: "resource_updated", uri: "docs://one" });
			expect((await stream.next()).data?.params?.uri).toBe(uri);
			expect(
				s.fixture.calls.filter((c) => c.method === "subscriptions/listen"),
			).toHaveLength(1);
			await stream.close();
			stream = undefined;
			await (await s.post("resources/unsubscribe", { uri }, session)).text();
			await vi.waitFor(() => expect(s.fixture.bus.listenerCount).toBe(0));

			// Tool call replay without double execution
			const toolRes = await s.post(
				"tools/call",
				{ name: alias("a", "echo"), arguments: { text: "once" } },
				session,
			);
			const cursor = /^id: (.+)$/m.exec(await toolRes.text())?.[1];
			expect(await (await s.get(session, cursor)).text()).toContain(
				'"text":"once"',
			);
			expect(
				s.fixture.calls.filter((c) => c.method === "tools/call"),
			).toHaveLength(1);
		} finally {
			await stream?.close();
			await s.close();
		}
	});

	it.each(["block", "account", "live check"] as const)(
		"rejects replay after %s change",
		async (change) => {
			const s = await setup();
			try {
				const session = await s.initialize();
				await (await s.post("resources/subscribe", { uri }, session)).text();
				const stream = sse(await s.get(session));
				await s.fixture.publish({
					kind: "resource_updated",
					uri: "docs://one",
				});
				const first = await stream.next();
				await stream.close();
				if (change === "block") s.rules.block.resources.push("docs://one");
				else if (change === "account") s.changeIdentity();
				else s.deny();
				const res = await s.get(session, first.id);
				expect(res.status).toBe(409);
				expect(await res.text()).not.toContain("docs://one");
			} finally {
				await s.close();
			}
		},
	);

	it("refuses server-question replay, cross-session/unknown/evicted/expired cursors, and closes on revocation", async () => {
		const s1 = await setup({}, true);
		try {
			const session = await s1.initialize();
			const stream = sse(
				await s1.post(
					"tools/call",
					{ name: alias("a", "echo"), arguments: { ask: true } },
					session,
				),
			);
			const priming = await stream.next();
			expect((await stream.next()).data?.method).toBe("roots/list");
			await stream.close();
			expect((await s1.get(session, priming.id)).status).toBe(409);
		} finally {
			await s1.close();
		}

		const s2 = await setup({ replayMaxEvents: 2, replayTtlMs: 100 });
		try {
			const session = await s2.initialize(),
				other = await s2.initialize();
			await (await s2.post("resources/subscribe", { uri }, session)).text();
			const stream = sse(await s2.get(session));
			await s2.fixture.publish({ kind: "resource_updated", uri: "docs://one" });
			const first = await stream.next();
			expect((await s2.get(other, first.id)).status).toBe(409);
			expect((await s2.get(session, "unknown-cursor")).status).toBe(409);
			for (let i = 0; i < 2; i++) {
				await s2.fixture.publish({
					kind: "resource_updated",
					uri: "docs://one",
				});
				await stream.next();
			}
			await stream.close();
			expect((await s2.get(session, first.id)).status).toBe(409);
			await s2.gateway.revoke("owner:agent");
			expect((await s2.get(session, first.id)).status).toBe(404);
		} finally {
			await s2.close();
		}

		const s3 = await setup({ replayTtlMs: 25 });
		try {
			const session = await s3.initialize();
			const cursor = /^id: (.+)$/m.exec(
				await (
					await s3.post("tools/call", { name: alias("a", "echo") }, session)
				).text(),
			)?.[1];
			vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1_000 });
			expect((await s3.get(session, cursor)).status).toBe(409);
		} finally {
			vi.useRealTimers();
			await s3.close();
		}
	});
});
