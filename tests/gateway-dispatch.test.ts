import { describe, expect, it, vi } from "vitest";
import {
	emptyRules,
	observeTool,
	resourceTemplateAlias,
	type Runtime,
	testAgentTool,
	type Upstream,
} from "../packages/gateway/src/index";
import { connectGatewayClient, mockMcpFetch } from "./helpers";

const docs = {
	name: "read_docs",
	description: "Reads the docs",
	inputSchema: { type: "object" as const, properties: {} },
};
/** An upstream that records each JSON-RPC method it receives, in order. */
function recordedUpstream(delayMs = 0) {
	const methods: string[] = [];
	let inFlight = 0,
		peak = 0;
	const upstream = mockMcpFetch(
		(server) => {
			server.setRequestHandler("tools/list", async () => {
				inFlight++;
				peak = Math.max(peak, inFlight);
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				inFlight--;
				return { tools: [docs] };
			});
			server.setRequestHandler("tools/call", async (request) => ({
				content: [{ type: "text", text: `ran ${request.params.name}` }],
			}));
			server.setRequestHandler("prompts/list", async () => ({
				prompts: [{ name: "review" }],
			}));
			server.setRequestHandler("prompts/get", async () => ({
				messages: [
					{ role: "user", content: { type: "text", text: "Review it" } },
				],
			}));
			server.setRequestHandler("resources/templates/list", async () => ({
				resourceTemplates: [{ uriTemplate: "docs://{page}", name: "Page" }],
			}));
			server.setRequestHandler("completion/complete", async () => ({
				completion: { values: ["intro"] },
			}));
		},
		{
			capabilities: { tools: {}, resources: {}, prompts: {}, completions: {} },
		},
	);
	const fetch: typeof globalThis.fetch = async (input, init) => {
		if (typeof init?.body === "string")
			methods.push(JSON.parse(init.body).method ?? "response");
		return upstream(input, init);
	};
	return { methods, fetch, peak: () => peak };
}
const source = (overrides: Partial<Upstream> = {}): Upstream => ({
	id: "a",
	namespace: "docs",
	label: "Docs",
	url: "http://fixture/mcp",
	transport: "http",
	headers: {},
	rules: [{ ...emptyRules(), full: true }],
	...overrides,
});
function runtimeFor(
	upstreams: Upstream[],
	fetch: typeof globalThis.fetch,
	overrides: Partial<Runtime> = {},
): Runtime {
	return {
		connections: async () => upstreams,
		admit: async () => {},
		record: async () => {},
		validateDestination: async () => {},
		fetch,
		...overrides,
	};
}
const sessions = (methods: string[]) =>
	methods.filter((method) => method === "initialize").length;

describe("one upstream session per call", () => {
	it("calls a readable tool name without listing tools first", async () => {
		const upstream = recordedUpstream();
		const client = await connectGatewayClient(
			runtimeFor([source()], upstream.fetch),
		);
		try {
			expect(
				(await client.callTool({ name: "docs__read_docs", arguments: {} }))
					.content,
			).toEqual([{ type: "text", text: "ran read_docs" }]);
			expect(sessions(upstream.methods)).toBe(1);
			expect(upstream.methods).not.toContain("tools/list");
		} finally {
			await client.close();
		}
	});
	it("checks a reviewed tool's live definition in the session that runs it", async () => {
		const upstream = recordedUpstream();
		const observe = vi.fn(async () => {});
		const reviewed = source({
			toolReview: {
				reviewed: new Map([["read_docs", observeTool(docs).digest]]),
				observe,
			},
		});
		const client = await connectGatewayClient(
			runtimeFor([reviewed], upstream.fetch),
		);
		try {
			await client.callTool({ name: "docs__read_docs", arguments: {} });
			expect(sessions(upstream.methods)).toBe(1);
			expect(
				upstream.methods.filter((method) => method.startsWith("tools/")),
			).toEqual(["tools/list", "tools/call"]);
		} finally {
			await client.close();
		}
	});
	it("refuses a changed definition before it runs", async () => {
		const upstream = recordedUpstream();
		const outcomes: string[] = [];
		const client = await connectGatewayClient(
			runtimeFor(
				[
					source({
						toolReview: {
							reviewed: new Map([["read_docs", "0".repeat(64)]]),
							observe: async () => {},
						},
					}),
				],
				upstream.fetch,
				{ record: async (_operation, outcome) => void outcomes.push(outcome) },
			),
		);
		try {
			await expect(
				client.callTool({ name: "docs__read_docs", arguments: {} }),
			).rejects.toThrow();
			expect(upstream.methods).not.toContain("tools/call");
			expect(outcomes).toContain("unreviewed");
		} finally {
			await client.close();
		}
	});
	it("refuses a tool its rules don't grant without contacting the upstream", async () => {
		const upstream = recordedUpstream();
		const rules = { ...emptyRules(), allow: { ...emptyRules().allow } };
		const client = await connectGatewayClient(
			runtimeFor([source({ rules: [rules] })], upstream.fetch),
		);
		try {
			await expect(
				client.callTool({ name: "docs__read_docs", arguments: {} }),
			).rejects.toThrow();
			expect(upstream.methods).toEqual([]);
		} finally {
			await client.close();
		}
	});
	it("gets a readable prompt name and completes a template in one session", async () => {
		const upstream = recordedUpstream();
		const client = await connectGatewayClient(
			runtimeFor([source()], upstream.fetch),
		);
		try {
			await client.getPrompt({ name: "docs__review" });
			expect(sessions(upstream.methods)).toBe(1);
			expect(upstream.methods).not.toContain("prompts/list");
			upstream.methods.length = 0;
			expect(
				(
					await client.complete({
						ref: {
							type: "ref/resource",
							uri: resourceTemplateAlias("a", "docs://{page}"),
						},
						argument: { name: "page", value: "in" },
					})
				).completion.values,
			).toEqual(["intro"]);
			expect(sessions(upstream.methods)).toBe(1);
			expect(upstream.methods).toContain("resources/templates/list");
		} finally {
			await client.close();
		}
	});
	it("tests a tool from the dashboard in one session", async () => {
		const upstream = recordedUpstream();
		const runtime = runtimeFor([source()], upstream.fetch);
		expect(
			await testAgentTool(runtime, source(), "read_docs", {}),
		).toMatchObject({ isError: false });
		expect(sessions(upstream.methods)).toBe(1);
		await expect(
			testAgentTool(runtime, source(), "missing", {}),
		).rejects.toThrow("Tool unavailable");
	});
});

describe("approval-gated tools", () => {
	const gated = (overrides: Partial<Upstream> = {}) =>
		source({
			rules: [{ ...emptyRules(), full: true, requireApproval: ["read_docs"] }],
			...overrides,
		});
	function permits() {
		const events: string[] = [];
		const approvals: NonNullable<Runtime["approvals"]> = {
			begin: vi.fn(async () => {
				events.push("begin");
				return { kind: "permit" as const, id: "permit-1" };
			}),
			release: async () => void events.push("release"),
			settle: async (_id, _operation, outcome) => void events.push(outcome),
		};
		return { events, approvals };
	}
	it("refuses an unreviewed definition before asking for approval", async () => {
		const upstream = recordedUpstream();
		const { events, approvals } = permits();
		const client = await connectGatewayClient(
			runtimeFor(
				[
					gated({
						toolReview: {
							reviewed: new Map([["read_docs", "0".repeat(64)]]),
							observe: async () => {},
						},
					}),
				],
				upstream.fetch,
				{ approvals },
			),
		);
		try {
			await expect(
				client.callTool({ name: "docs__read_docs", arguments: {} }),
			).rejects.toThrow();
			expect(approvals.begin).not.toHaveBeenCalled();
			expect(events).toEqual([]);
			expect(upstream.methods).not.toContain("tools/call");
		} finally {
			await client.close();
		}
	});
	it("checks the destination before consuming the permit", async () => {
		const upstream = recordedUpstream();
		const { events, approvals } = permits();
		let checks = 0;
		const client = await connectGatewayClient(
			runtimeFor([gated()], upstream.fetch, {
				approvals,
				fetchEnforcesDestination: true,
				// The address passes when the session opens and fails before the call.
				validateDestination: async () => {
					if (++checks > 1) throw new Error("Destination refused");
				},
			}),
		);
		try {
			await expect(
				client.callTool({ name: "docs__read_docs", arguments: {} }),
			).rejects.toThrow();
			expect(events).toContain("begin");
			expect(events).not.toContain("consumed");
			expect(upstream.methods).not.toContain("tools/call");
		} finally {
			await client.close();
		}
	});
});

describe("list requests across connections", () => {
	it("reads catalogs concurrently, at most six at once, in connection order", async () => {
		const upstream = recordedUpstream(20);
		const upstreams = Array.from({ length: 10 }, (_, index) =>
			source({ id: `c${index}`, namespace: `n${index}`, label: `S${index}` }),
		);
		const client = await connectGatewayClient(
			runtimeFor(upstreams, upstream.fetch),
		);
		try {
			const { tools } = await client.listTools();
			expect(tools.map((tool) => tool.name)).toEqual(
				upstreams.map((_, index) => `n${index}__read_docs`),
			);
			expect(upstream.peak()).toBeGreaterThan(1);
			expect(upstream.peak()).toBeLessThanOrEqual(6);
		} finally {
			await client.close();
		}
	});
	it("fails the list when any connection fails", async () => {
		const upstream = recordedUpstream();
		const failing: typeof fetch = async (input, init) =>
			new URL(input instanceof Request ? input.url : String(input)).host ===
			"broken"
				? new Response("down", { status: 503 })
				: upstream.fetch(input, init);
		const client = await connectGatewayClient(
			runtimeFor(
				[
					source(),
					source({ id: "b", namespace: "other", url: "http://broken/mcp" }),
				],
				failing,
			),
		);
		try {
			await expect(client.listTools()).rejects.toThrow();
		} finally {
			await client.close();
		}
	});
});

describe("live checks on an open upstream", () => {
	it("read only the connection being checked when the runtime offers it", async () => {
		const upstream = recordedUpstream();
		const connections = vi.fn(async () => [source()]);
		const connection = vi.fn(async (id: string) =>
			id === "a" ? source() : undefined,
		);
		const client = await connectGatewayClient({
			...runtimeFor([], upstream.fetch),
			connections,
			connection,
		});
		try {
			await client.callTool({ name: "docs__read_docs", arguments: {} });
			expect(connections).toHaveBeenCalledTimes(1);
			expect(connection).toHaveBeenCalled();
		} finally {
			await client.close();
		}
	});
	it("fail closed when the checked connection changed", async () => {
		const upstream = recordedUpstream();
		let checks = 0;
		const client = await connectGatewayClient({
			...runtimeFor([source()], upstream.fetch),
			// The connection's credentials change after the first live check.
			connection: async () =>
				++checks > 1 ? source({ headers: { Authorization: "x" } }) : source(),
		});
		try {
			await expect(
				client.callTool({ name: "docs__read_docs", arguments: {} }),
			).rejects.toThrow();
			expect(upstream.methods).not.toContain("tools/call");
		} finally {
			await client.close();
		}
	});
	it("validate each request once when fetch enforces the destination policy", async () => {
		const upstream = recordedUpstream();
		const validate = vi.fn(async () => {});
		for (const fetchEnforcesDestination of [false, true]) {
			validate.mockClear();
			const client = await connectGatewayClient(
				runtimeFor([source()], upstream.fetch, {
					validateDestination: validate,
					fetchEnforcesDestination,
				}),
			);
			try {
				await client.callTool({ name: "docs__read_docs", arguments: {} });
			} finally {
				await client.close();
			}
			// With a policy-enforcing fetch only the open validates the address.
			if (fetchEnforcesDestination) expect(validate).toHaveBeenCalledTimes(1);
			else expect(validate.mock.calls.length).toBeGreaterThan(1);
		}
	});
});
