import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
	alias,
	createMcpGateway,
	emptyRules,
	operationCapability,
	permitted,
	type Runtime,
	resourceAlias,
	resourceTemplateAlias,
} from "../packages/gateway/src/index";
import { sessionHandler } from "../packages/gateway/src/sessions";
import { defined, sessionFixture } from "./helpers";

function setup(opts?: Parameters<typeof createMcpGateway>[0]) {
	const f = sessionFixture();
	const rules = emptyRules();
	rules.full = true;
	let identity = "account-one",
		active = true;
	const runtime: Runtime = {
		sessionKey: "owner:agent-a",
		authenticate: async () => {
			if (!active) throw new Error("revoked");
		},
		connections: async () => [
			{
				id: "a",
				identityKey: identity,
				label: "Private source",
				url: "https://fixture/mcp",
				transport: "http",
				headers: {},
				rules: [rules],
			},
		],
		check: async (_id, kind, target) => {
			if (!active || !kind || (target && !permitted([rules], kind, target)))
				throw new Error("denied");
		},
		admit: async (op) => {
			const kind = operationCapability(op);
			if (
				!active ||
				!kind ||
				(op.target && !permitted([rules], kind, op.target))
			)
				throw new Error("denied");
		},
		record: async () => {},
		validateDestination: async () => {},
		fetch: f.request,
	};
	const gateway = createMcpGateway(opts);
	return {
		f,
		runtime,
		gateway,
		rules,
		changeIdentity: () => {
			identity = "account-two";
		},
		revoke: () => {
			active = false;
		},
	};
}

async function agent(
	s: ReturnType<typeof setup>,
	name: string,
	runtime = s.runtime,
) {
	const client = new Client(
		{ name, version: "1" },
		{ capabilities: { roots: {}, sampling: {}, elicitation: { form: {} } } },
	);
	client.setRequestHandler("roots/list", async () => ({
		roots: [{ uri: `file:///${name}` }],
	}));
	client.setRequestHandler("sampling/createMessage", async () => ({
		model: name,
		role: "assistant",
		content: { type: "text", text: `sample-${name}` },
	}));
	client.setRequestHandler("elicitation/create", async () => ({
		action: "decline",
	}));
	const transport = new StreamableHTTPClientTransport(
		new URL("https://gateway/mcp"),
		{
			fetch: (input, init) =>
				s.gateway.handle(
					new Request(
						input instanceof Request ? input.url : String(input),
						init,
					),
					runtime,
				),
		},
	);
	await client.connect(transport);
	return { client, transport };
}

const initReq = () =>
	new Request("https://gateway/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "t", version: "1" },
			},
		}),
	});

describe("authenticated stateful MCP forwarding", () => {
	it("routes concurrent nested interactions, rejects session theft, deletes sessions and guards mid-call changes", async () => {
		const s = setup();
		const a = await agent(s, "agent-a"),
			b = await agent(s, "agent-b", {
				...s.runtime,
				sessionKey: "owner:agent-b",
			});
		try {
			const progress: number[] = [];
			const [r1, r2] = await Promise.all([
				a.client.callTool(
					{ name: alias("a", "interactive"), arguments: {} },
					{ onprogress: (e) => progress.push(e.progress) },
				),
				b.client.callTool({ name: alias("a", "interactive"), arguments: {} }),
			]);
			expect(JSON.stringify(r1)).toContain("sample-agent-a");
			expect(JSON.stringify(r2)).toContain("sample-agent-b");
			expect(progress).toEqual([1]);

			expect(
				(
					await s.gateway.handle(
						new Request("https://gateway/mcp", {
							headers: {
								"mcp-session-id": defined(a.transport.sessionId),
								Accept: "text/event-stream",
							},
						}),
						{ ...s.runtime, sessionKey: "another:agent" },
					)
				).status,
			).toBe(404);
			expect(
				(
					await s.gateway.handle(
						new Request("https://gateway/mcp", {
							method: "DELETE",
							headers: { "mcp-session-id": defined(a.transport.sessionId) },
						}),
						s.runtime,
					)
				).status,
			).toBe(200);
			expect(s.gateway.size).toBe(1);
		} finally {
			await a.client.close();
			await b.client.close();
			await s.gateway.close();
			await s.f.close();
		}

		for (const mode of ["account", "permission"] as const) {
			const s2 = setup(),
				a2 = await agent(s2, mode);
			a2.client.setRequestHandler("roots/list", async () => {
				if (mode === "account") s2.changeIdentity();
				else s2.rules.block.tools.push("roots_only");
				return { roots: [{ uri: "file:///private" }] };
			});
			try {
				await expect(
					a2.client.callTool({ name: alias("a", "roots_only"), arguments: {} }),
				).rejects.toThrow();
				expect(s2.f.seen).toEqual([]);
			} finally {
				await a2.client.close();
				await s2.gateway.close();
				await s2.f.close();
			}
		}
	});

	it("handles resource subscriptions, unsubscriptions, blocks and identity changes", async () => {
		const s = setup(),
			a = await agent(s, "sub");
		const updates: string[] = [];
		a.client.setNotificationHandler("notifications/resources/updated", (n) => {
			updates.push(n.params.uri);
		});
		try {
			const uri = resourceAlias("a", "docs://one"),
				expanded = resourceTemplateAlias("a", "docs://one");
			await a.client.subscribeResource({ uri });
			await a.client.subscribeResource({ uri: expanded });
			await s.f.publish();
			await vi.waitFor(() =>
				expect(new Set(updates)).toEqual(new Set([uri, expanded])),
			);
			await a.client.unsubscribeResource({ uri });
			await a.client.unsubscribeResource({ uri: expanded });
			expect(s.f.upstreams.every((e) => !e.subscribed.size)).toBe(true);

			updates.length = 0;
			await a.client.subscribeResource({ uri });
			const before = s.f.aborted();
			s.rules.block.resources.push("docs://one");
			await s.f.publish();
			await vi.waitFor(() => expect(s.f.aborted()).toBeGreaterThan(before), {
				timeout: 3000,
			});
			expect(updates).toEqual([]);
		} finally {
			await a.client.close();
			await s.gateway.close();
			await s.f.close();
		}
	});

	it("enforces idle expiry, per-agent/owner capacity, rate limits and pending reservations", async () => {
		const s1 = setup({
			idleMs: 100,
			maxSessions: 1,
			maxSessionsPerAgent: 1,
			maxSessionsPerOwner: 1,
		});
		const a1 = await agent(s1, "expiry");
		try {
			await expect(agent(s1, "cap")).rejects.toThrow();
			await vi.waitFor(() => expect(s1.gateway.size).toBe(0), {
				timeout: 3000,
			});
		} finally {
			await a1.client.close();
			await s1.gateway.close();
			await s1.f.close();
		}

		const s2 = setup({ maxSessionsPerAgent: 1, maxSessionsPerOwner: 2 });
		const c1 = await agent(s2, "a1"),
			c2 = await agent(s2, "a2", {
				...s2.runtime,
				sessionKey: "owner:agent-b",
			});
		try {
			await expect(agent(s2, "same")).rejects.toThrow("capacity");
			await expect(
				agent(s2, "third", { ...s2.runtime, sessionKey: "owner:agent-c" }),
			).rejects.toThrow("capacity");
		} finally {
			await c1.client.close();
			await c2.client.close();
			await s2.gateway.close();
			await s2.f.close();
		}

		const s3 = setup();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			for (let i = 0; i < 60; i++) {
				const r = await s3.gateway.handle(initReq(), s3.runtime);
				expect(r.status).toBe(200);
				await r.body?.cancel();
				await s3.gateway.revoke(defined(s3.runtime.sessionKey));
			}
			expect((await s3.gateway.handle(initReq(), s3.runtime)).status).toBe(503);
			clock.mockReturnValue(now + 1000);
			const refilled = await s3.gateway.handle(initReq(), s3.runtime);
			expect(refilled.status).toBe(200);
			await refilled.body?.cancel();
		} finally {
			clock.mockRestore();
			await s3.gateway.close();
			await s3.f.close();
		}

		// Pending initialization counts against capacity
		const s4 = setup();
		let release!: () => void, entered!: () => void;
		const waiting = new Promise<void>((r) => {
			release = r;
		});
		const started = new Promise<void>((r) => {
			entered = r;
		});
		const reg = sessionHandler(
			() => {
				const srv = new Server({ name: "p", version: "1" });
				const conn = srv.connect.bind(srv);
				srv.connect = async (...args) => {
					entered();
					await waiting;
					return conn(...args);
				};
				return srv;
			},
			async () => new Response(null, { status: 400 }),
			{ maxSessionsPerAgent: 1 },
		);
		const first = reg.handle(initReq(), s4.runtime);
		await started;
		try {
			const second = reg.handle(initReq(), s4.runtime);
			release();
			expect((await second).status).toBe(503);
		} finally {
			release();
			await (await first).body?.cancel();
			await reg.close();
			await s4.gateway.close();
			await s4.f.close();
		}
	});
});
