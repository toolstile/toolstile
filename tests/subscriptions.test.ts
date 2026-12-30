import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
	CLIENT_CAPABILITIES_META_KEY,
	CLIENT_INFO_META_KEY,
	PROTOCOL_VERSION_META_KEY,
	SUBSCRIPTION_ID_META_KEY,
} from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
	alias,
	createMcpGateway,
	emptyRules,
	type Operation,
	operationCapability,
	permitted,
	type Runtime,
	resourceAlias,
	resourceTemplateAlias,
} from "../packages/gateway/src/index";
import {
	serveFixture,
	startSessionFixture,
	subscriptionFixture,
} from "./helpers";

async function setup(
	legacySse = false,
	options: Parameters<typeof createMcpGateway>[0] = {},
) {
	const fixture = await subscriptionFixture(legacySse);
	const rules = emptyRules();
	rules.full = true;
	let active = true,
		identity = "first";
	const operations: Operation[] = [],
		checks: string[] = [];
	const runtime: Runtime = {
		sessionKey: "owner:agent",
		authenticate: async () => {
			if (!active) throw new Error("Revoked");
		},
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
		admit: async (op) => {
			const kind = operationCapability(op);
			if (
				!active ||
				!kind ||
				(op.target && !permitted([rules], kind, op.target))
			)
				throw new Error("Denied");
			operations.push(op);
		},
		check: async (_id, kind, target) => {
			if (!active || !kind || (target && !permitted([rules], kind, target)))
				throw new Error("Denied");
			checks.push(`${kind}:${target ?? "list"}`);
		},
		record: async () => {},
		validateDestination: async () => {},
	};
	const gateway = createMcpGateway(options);
	const http = await serveFixture((input, init) =>
		gateway.handle(new Request(input, init), runtime),
	);
	const agent = async (key = "owner:agent") => {
		const client = new Client(
			{ name: key, version: "1" },
			{ versionNegotiation: { mode: { pin: "2026-07-28" } } },
		);
		await client.connect(
			new StreamableHTTPClientTransport(
				new URL(http.url),
				key === runtime.sessionKey
					? {}
					: {
							fetch: (i, init) =>
								gateway.handle(new Request(i, init), {
									...runtime,
									sessionKey: key,
								}),
						},
			),
		);
		return client;
	};
	return {
		fixture,
		gateway,
		runtime,
		rules,
		operations,
		checks,
		agent,
		revoke: () => {
			active = false;
		},
		changeIdentity: () => {
			identity = "second";
		},
		close: async () => {
			await gateway.close();
			await fixture.close();
			await http.close();
		},
	};
}
const uri = resourceAlias("a", "docs://one");

describe("modern subscriptions over HTTP", () => {
	it.each([false, true])(
		"forwards filtered updates & catalog changes (legacySse=%s), revokes and re-listens",
		async (legacySse) => {
			const s = await setup(legacySse),
				client = await s.agent(),
				second = await s.agent("owner:other");
			const updates: string[] = [],
				changes: string[] = [];
			client.setNotificationHandler("notifications/resources/updated", (e) => {
				updates.push(e.params.uri);
			});
			client.setNotificationHandler("notifications/tools/list_changed", () => {
				changes.push("tools");
			});
			client.setNotificationHandler(
				"notifications/resources/list_changed",
				() => {
					changes.push("resources");
				},
			);
			const expanded = resourceTemplateAlias("a", "docs://one");
			try {
				const sub = await client.listen({
					toolsListChanged: true,
					resourcesListChanged: true,
					resourceSubscriptions: [uri, expanded],
				});
				expect(sub.honoredFilter).toEqual({
					toolsListChanged: true,
					resourcesListChanged: true,
					resourceSubscriptions: [uri, expanded],
				});
				await s.fixture.publish({
					kind: "resource_updated",
					uri: "docs://other",
				});
				await s.fixture.publish({
					kind: "resource_updated",
					uri: "docs://one",
				});
				await s.fixture.publish({ kind: "tools_list_changed" });
				await s.fixture.publish({ kind: "resources_list_changed" });
				await vi.waitFor(() => {
					expect(new Set(updates)).toEqual(new Set([uri, expanded]));
					expect([...changes].sort()).toEqual(["resources", "tools"]);
				});
				expect(s.operations.every((op) => op.maintenance)).toBe(true);
				expect(
					(
						await client.callTool({
							name: alias("a", "echo"),
							arguments: { text: "ok" },
						})
					).content,
				).toEqual([{ type: "text", text: "ok" }]);
				await sub.close();
				expect(await sub.closed).toBe("local");

				// Per-agent revoke + disconnect + re-listen
				const a = await client.listen({ resourceSubscriptions: [uri] }),
					b = await second.listen({ resourceSubscriptions: [uri] });
				await s.gateway.revoke("owner:agent");
				expect(await a.closed).toBe("remote");
				expect(s.gateway.subscriptionStreams).toBe(1);
				await s.fixture.disconnect();
				expect(await b.closed).toBe("remote");
				await vi.waitFor(() => expect(s.gateway.subscriptionStreams).toBe(0));
				const next = await second.listen({ resourceSubscriptions: [uri] });
				await next.close();
			} finally {
				await client.close();
				await second.close();
				await s.close();
			}
		},
	);

	it.each(["block", "identity", "authentication"] as const)(
		"stops live stream on %s change",
		async (change) => {
			const s = await setup(),
				client = await s.agent();
			const updates: string[] = [];
			client.setNotificationHandler("notifications/resources/updated", (e) => {
				updates.push(e.params.uri);
			});
			try {
				const sub = await client.listen({ resourceSubscriptions: [uri] });
				if (change === "block") s.rules.block.resources.push("docs://one");
				else if (change === "identity") s.changeIdentity();
				else s.revoke();
				await s.fixture.publish({
					kind: "resource_updated",
					uri: "docs://one",
				});
				expect(await sub.closed).toBe("remote");
				expect(updates).toEqual([]);
				await vi.waitFor(() => expect(s.fixture.bus.listenerCount).toBe(0));
			} finally {
				await client.close();
				await s.close();
			}
		},
	);

	it.each(["legacy", "modern"] as const)(
		"checks a notification to its end before the gateway has closed (%s agent)",
		async (protocol) => {
			const s = await setup();
			const client = new Client(
				{ name: "agent", version: "1" },
				{
					versionNegotiation: {
						mode: protocol === "legacy" ? "legacy" : { pin: "2026-07-28" },
					},
				},
			);
			await client.connect(
				new StreamableHTTPClientTransport(new URL("https://gateway/mcp"), {
					fetch: (input, init) =>
						s.gateway.handle(new Request(input, init), s.runtime),
				}),
			);
			let release: (() => void) | undefined;
			let closed = false;
			const late: string[] = [];
			try {
				if (protocol === "legacy") await client.subscribeResource({ uri });
				else await client.listen({ resourceSubscriptions: [uri] });
				const { connections } = s.runtime;
				s.runtime.connections = async () => {
					if (closed) late.push("connections");
					return connections();
				};
				s.runtime.check = () =>
					new Promise((done) => {
						release = done;
					});
				await s.fixture.publish({
					kind: "resource_updated",
					uri: "docs://one",
				});
				await vi.waitFor(() => expect(release).toBeDefined());
				const closing = s.gateway.close().then(() => {
					closed = true;
				});
				await new Promise((done) => setTimeout(done, 200));
				expect(closed).toBe(false);
				release?.();
				await closing;
				await new Promise((done) => setTimeout(done, 50));
				expect(late).toEqual([]);
			} finally {
				release?.();
				await client.close();
				await s.close();
			}
		},
	);

	it("handles AbortSignal, legacy Streamable HTTP bridge, graceful shutdown, wire framing, framework Request and capacity", async () => {
		const s = await setup(false, { maxSubscriptionStreamsPerAgent: 1 }),
			client = await s.agent();
		try {
			s.rules.block.resources.push("docs://one");
			await expect(
				client.listen({ resourceSubscriptions: [uri] }),
			).rejects.toThrow("Resource unavailable");
			s.rules.block.resources.length = 0;

			const abort = new AbortController();
			const sub = await client.listen(
				{ resourceSubscriptions: [uri] },
				{ signal: abort.signal },
			);
			await expect(client.listen({ toolsListChanged: true })).rejects.toThrow(
				"Subscription capacity",
			);
			abort.abort();
			expect(await sub.closed).toBe("local");
			await vi.waitFor(() => expect(s.gateway.subscriptionStreams).toBe(0));

			// Wire acknowledgement framing (no SSE id:)
			const res = await s.gateway.handle(
				new Request("https://gateway/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": "subscriptions/listen",
						"Last-Event-ID": "ignored",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 91,
						method: "subscriptions/listen",
						params: {
							notifications: { resourceSubscriptions: [uri] },
							_meta: {
								[PROTOCOL_VERSION_META_KEY]: "2026-07-28",
								[CLIENT_INFO_META_KEY]: { name: "wire", version: "1" },
								[CLIENT_CAPABILITIES_META_KEY]: {},
							},
						},
					}),
				}),
				s.runtime,
			);
			expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
			const reader = res.body!.getReader(),
				dec = new TextDecoder();
			const ack = dec.decode((await reader.read()).value);
			expect(ack).not.toMatch(/^id:/m);
			expect(
				JSON.parse(ack.split("data: ")[1]).params._meta[
					SUBSCRIPTION_ID_META_KEY
				],
			).toBe(91);
			await reader.cancel();
			reader.releaseLock();
			await vi.waitFor(() => expect(s.gateway.subscriptionStreams).toBe(0));

			// Framework request wrapper without native Request brand
			const wrappedClient = new Client(
				{ name: "wrap", version: "1" },
				{ versionNegotiation: { mode: { pin: "2026-07-28" } } },
			);
			await wrappedClient.connect(
				new StreamableHTTPClientTransport(new URL("https://gateway/mcp"), {
					fetch: (i, init) => {
						const r = new Request(i, init);
						return s.gateway.handle(
							{
								url: r.url,
								method: r.method,
								headers: r.headers,
								get body() {
									return r.body;
								},
								signal: r.signal,
								clone: () => r.clone(),
							} as Request,
							s.runtime,
						);
					},
				}),
			);
			expect(
				(await wrappedClient.listTools()).tools.map((t) => t.name),
			).toEqual([alias("a", "echo")]);
			await wrappedClient.close();

			// Graceful shutdown
			const gsub = await client.listen({ toolsListChanged: true });
			await s.gateway.close();
			expect(await gsub.closed).toBe("graceful");
		} finally {
			await client.close();
			await s.close();
		}

		// Legacy Streamable HTTP bridge
		const legacy = await startSessionFixture(),
			s2 = await setup();
		const src = (await s2.runtime.connections())[0];
		s2.runtime.connections = async () => [{ ...src, url: legacy.url }];
		const c2 = await s2.agent(),
			updates: string[] = [];
		c2.setNotificationHandler("notifications/resources/updated", (n) => {
			updates.push(n.params.uri);
		});
		try {
			const sub = await c2.listen({
				toolsListChanged: true,
				resourcesListChanged: true,
				resourceSubscriptions: [uri],
			});
			expect(sub.honoredFilter).toEqual({
				resourcesListChanged: true,
				resourceSubscriptions: [uri],
			});
			await legacy.publish();
			await vi.waitFor(() => expect(updates).toEqual([uri]));
			await sub.close();
		} finally {
			await c2.close();
			await s2.close();
			await legacy.close();
		}
	});
});
