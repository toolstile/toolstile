import { describe, expect, it } from "vitest";
import {
	AccessRefusedError,
	alias,
	approvalRequest,
	emptyRules,
	type ObservedTool,
	observeTool,
	type Rules,
	type Upstream,
} from "../packages/gateway/src/index";
import { connectGatewayClient, gatewayRuntime, mockMcpFetch } from "./helpers";

type FixtureTool = {
	name: string;
	description?: string;
	inputSchema: { type: "object"; [k: string]: unknown };
};
const read: FixtureTool = {
	name: "read",
	description: "Read a document",
	inputSchema: { type: "object" },
};
const write: FixtureTool = {
	name: "write",
	description: "Write a document",
	inputSchema: { type: "object", properties: { body: { type: "string" } } },
};

async function gateway(
	tools: FixtureTool[],
	rules: Rules,
	reviewed?: Map<string, string>,
) {
	const calls: string[] = [],
		observed: ObservedTool[] = [],
		outcomes: [string, string][] = [];
	const upstream: Upstream = {
		id: "a",
		label: "Fixture",
		url: "http://fixture/mcp",
		transport: "http",
		headers: {},
		rules: [rules],
		...(reviewed
			? {
					toolReview: {
						reviewed,
						observe: async (t) => {
							observed.push(...t);
						},
					},
				}
			: {}),
	};
	const client = await connectGatewayClient(
		gatewayRuntime(
			mockMcpFetch(
				(s) => {
					s.setRequestHandler("tools/list", async () => ({ tools }));
					s.setRequestHandler("tools/call", async (r) => {
						calls.push(r.params.name);
						return { content: [{ type: "text", text: r.params.name }] };
					});
				},
				{ capabilities: { tools: {} } },
			),
			{
				connections: async () => [upstream],
				record: async (op, out) => {
					if (op.method === "tools/call") outcomes.push([op.target ?? "", out]);
				},
				refusalHint: (r) =>
					r === "unreviewed"
						? "review at https://example.test/review"
						: undefined,
			},
		),
	);
	return { client, calls, observed, outcomes, upstream };
}

describe("tool definition review", () => {
	it("normalizes key order & whitespace, detects wording/schema changes, and binds approvals", () => {
		const base = observeTool({ ...read });
		expect(
			observeTool({
				inputSchema: { type: "object" },
				description: "  Read a document\n",
				name: "read",
			}).digest,
		).toBe(base.digest);
		expect(
			observeTool({ ...read, description: "Read and delete" }).digest,
		).not.toBe(base.digest);
		expect(
			observeTool({ ...read, inputSchema: { type: "object", required: [] } })
				.digest,
		).not.toBe(base.digest);

		const reviewed = new Map([["read", "one"]]);
		const up: Upstream = {
			id: "a",
			label: "Fixture",
			url: "http://fixture/mcp",
			transport: "http",
			headers: {},
			rules: [{ ...emptyRules(), requireApproval: ["read"] }],
			toolReview: { reviewed, observe: async () => {} },
		};
		const before = approvalRequest(up, { name: "read", arguments: {} }).binding;
		reviewed.set("read", "two");
		expect(
			approvalRequest(up, { name: "read", arguments: {} }).binding,
		).not.toBe(before);
		const { toolReview: _, ...unreviewed } = up;
		expect(
			approvalRequest(unreviewed, { name: "read", arguments: {} }).binding,
		).not.toContain("definition");
	});

	it("holds new and changed tools until reviewed and distinguishes blocked/ungranted refusals", async () => {
		const full = { ...emptyRules(), full: true };
		const g0 = await gateway([read, write], full);
		try {
			expect((await g0.client.listTools()).tools).toHaveLength(2);
			await g0.client.callTool({ name: alias("a", "write"), arguments: {} });
			expect(g0.calls).toEqual(["write"]);
		} finally {
			await g0.client.close();
		}

		const reviewed = new Map([["read", observeTool({ ...read }).digest]]);
		const tools = [{ ...read }, { ...write }];
		const g1 = await gateway(tools, full, reviewed);
		try {
			expect((await g1.client.listTools()).tools.map((t) => t.name)).toEqual([
				alias("a", "read"),
			]);
			expect(g1.observed.map((t) => t.name)).toEqual(["write"]);
			tools[0].description = "Read and email";
			const refused = g1.client.callTool({
				name: alias("a", "read"),
				arguments: {},
			});
			await expect(refused).rejects.toThrow(
				/new or changed.*https:\/\/example\.test\/review/,
			);
			expect(g1.outcomes).toEqual([[alias("a", "read"), "unreviewed"]]);
			reviewed.set("read", observeTool(tools[0]).digest);
			await g1.client.callTool({ name: alias("a", "read"), arguments: {} });
			expect(g1.calls).toEqual(["read"]);
		} finally {
			await g1.client.close();
		}

		const restricted = {
			...emptyRules(),
			allow: { tools: ["read"], resources: [], prompts: [] },
			block: { tools: ["write"], resources: [], prompts: [] },
		};
		const g2 = await gateway([read, write], restricted);
		try {
			await expect(
				g2.client.callTool({ name: alias("a", "write"), arguments: {} }),
			).rejects.toThrow(/blocks it for this agent/);
			expect(
				new AccessRefusedError("not_granted", "This tool").message,
			).toMatch(/has not granted this agent access/);
		} finally {
			await g2.client.close();
		}
	});
});
