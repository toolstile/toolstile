import { expect, it } from "vitest";
import { agentTools } from "../packages/api/src/agent-tools";
import { builtInTools } from "../packages/api/src/built-in-tools";
import type { CatalogEntry } from "../packages/api/src/connectors";
import {
	alias,
	emptyRules,
	type Operation,
	type Upstream,
} from "../packages/gateway/src/index";
import { connectGatewayClient } from "./helpers";

const entry = (
	slug: string,
	name: string,
	extra: Partial<CatalogEntry> = {},
): CatalogEntry => ({
	slug,
	featured: false,
	listed: true,
	name,
	publisher: name,
	description: `${name} tools`,
	categories: ["development"],
	keywords: [],
	capabilities: [],
	documentation: `https://${slug}.example/docs`,
	endpoint: `https://${slug}.example/mcp`,
	authMethods: ["oauth"],
	requirements: "",
	fields: [],
	...extra,
});
const catalog = [
	entry("github", "GitHub", {
		keywords: ["pull requests"],
		toolSnapshot: {
			observedAt: "2026-10-30T00:00:00.000Z",
			source: "discovery",
			tools: [{ name: "list_issues", annotations: { readOnlyHint: true } }],
			resources: [],
			prompts: [],
		},
	}),
	entry("notes", "Notes", {
		fields: [
			{
				name: "project_ref",
				label: "Project",
				help: "",
				required: false,
				kind: "identifier",
			},
		],
	}),
];

async function connect(upstreams: Upstream[]) {
	const operations: Operation[] = [];
	const client = await connectGatewayClient({
		connections: async () => upstreams,
		admit: async (op) => {
			operations.push(op);
		},
		record: async () => {},
		validateDestination: async () => {},
		tools: agentTools({
			catalog: async () => catalog,
			connections: async () => upstreams,
		}),
	});
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const r = await client.callTool({ name, arguments: args });
		return {
			isError: r.isError === true,
			text: (r.content as { text: string }[])[0].text,
		};
	};
	return { client, call, operations };
}

it("lists unmetered built-in tools, searches catalog entries, and scopes get_my_access without leaking headers", async () => {
	const { client, call, operations } = await connect([]);
	try {
		const { tools } = await client.listTools();
		expect(tools.map(({ name, title }) => ({ name, title }))).toEqual(
			builtInTools.map(({ name, title }) => ({ name, title })),
		);
		for (const t of tools)
			expect(t.annotations).toMatchObject({
				readOnlyHint: true,
				destructiveHint: false,
			});
		expect(JSON.parse((await call("get_my_access")).text).connections).toEqual(
			[],
		);
		expect(operations).toEqual([]);

		expect(
			JSON.parse(
				(await call("search_catalog", { query: "pull requests" })).text,
			).services.map((s: { id: string }) => s.id),
		).toEqual(["github"]);
		expect(
			JSON.parse((await call("get_catalog_entry", { id: "github" })).text),
		).toMatchObject({
			id: "github",
			suggestedUrl: "https://github.example/mcp",
			toolSnapshot: { tools: [{ name: "list_issues", readOnly: true }] },
		});
		expect(
			JSON.parse((await call("get_catalog_entry", { id: "notes" })).text)
				.settings,
		).toEqual([
			{ name: "project_ref", label: "Project", help: "", required: false },
		]);
		expect(await call("get_catalog_entry", { id: "hidden" })).toMatchObject({
			isError: true,
		});
		expect(await call("search_catalog", { limit: 500 })).toMatchObject({
			isError: true,
		});
	} finally {
		await client.close();
	}

	const rules = {
		...emptyRules(),
		allow: { tools: ["read", "delete"], resources: [], prompts: [] },
		block: { tools: ["delete"], resources: [], prompts: [] },
		requireApproval: ["write"],
	};
	const mk = (id: string, label: string, r: Upstream["rules"]): Upstream => ({
		id,
		label,
		url: `https://${id}.example/mcp`,
		transport: "http",
		headers: { Authorization: "Bearer secret" },
		rules: r,
	});
	const g = await connect([
		mk("a", "Docs", [rules]),
		mk("b", "All", [{ ...emptyRules(), full: true }]),
		mk("c", "None", [emptyRules()]),
	]);
	try {
		const { text } = await g.call("get_my_access");
		expect(text).not.toContain("secret");
		expect(JSON.parse(text).connections).toEqual([
			{
				connection: "Docs",
				allTools: false,
				tools: [
					{
						name: "read",
						gatewayName: alias("a", "read"),
						approvalRequired: false,
					},
					{
						name: "write",
						gatewayName: alias("a", "write"),
						approvalRequired: true,
					},
				],
			},
			{ connection: "All", allTools: true, tools: [] },
		]);
	} finally {
		await g.client.close();
	}
});
