import { UriTemplate } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import {
	alias,
	emptyRules,
	inspect,
	type Operation,
	operationCapability,
	permitted,
	type Runtime,
	resourceAlias,
	resourceTemplateAlias,
} from "../packages/gateway/src/index";
import {
	connectGatewayClient,
	defined,
	gatewayRuntime,
	mockMcpFetch,
} from "./helpers";

it("expands resource templates, filters completions, enforces live blocks and paginates inspect", async () => {
	const rules = emptyRules();
	rules.allow.resources = ["docs://project/{path}{?revision}"];
	rules.allow.prompts = ["review"];
	rules.block.resources = ["docs://project/secret?revision=main"];
	const operations: Operation[] = [],
		reads: string[] = [],
		completions: unknown[] = [];
	const upstream = {
		id: "a",
		label: "Docs",
		url: "https://fixture/mcp",
		transport: "http",
		headers: {},
		rules: [rules],
	};

	const runtime: Runtime = {
		connections: async () => [upstream],
		admit: async (op) => {
			operations.push(op);
			const kind = operationCapability(op);
			if (
				!kind ||
				(op.target
					? !permitted([rules], kind, op.target)
					: !rules.full && !rules.allow[kind].length)
			)
				throw new Error("denied");
		},
		record: async () => {},
		validateDestination: async () => {},
		fetch: mockMcpFetch(
			(s) => {
				s.setRequestHandler("resources/list", async (req) =>
					req.params?.cursor
						? {
								resources: [
									{
										name: "Second",
										uri: "docs://project/second?revision=main",
									},
								],
							}
						: {
								resources: [
									{ name: "First", uri: "docs://project/first?revision=main" },
								],
								nextCursor: "second",
							},
				);
				s.setRequestHandler("resources/templates/list", async () => ({
					resourceTemplates: [
						{
							name: "Doc",
							description: "  A document  ",
							uriTemplate: "docs://project/{path}{?revision}",
						},
					],
				}));
				s.setRequestHandler("resources/read", async (req) => {
					reads.push(req.params.uri);
					return { contents: [{ uri: req.params.uri, text: "document" }] };
				});
				s.setRequestHandler("prompts/list", async () => ({
					prompts: [{ name: "review", arguments: [{ name: "language" }] }],
				}));
				s.setRequestHandler("prompts/get", async () => ({
					messages: [
						{
							role: "user",
							content: {
								type: "resource",
								resource: {
									uri: "docs://project/first?revision=main",
									text: "Review",
								},
							},
						},
					],
				}));
				s.setRequestHandler("completion/complete", async (req) => {
					completions.push(req.params);
					return {
						completion: {
							values:
								req.params.ref.type === "ref/prompt"
									? ["typescript"]
									: ["public", "secret"],
							total: 2,
							hasMore: false,
						},
					};
				});
			},
			{ capabilities: { resources: {}, prompts: {}, completions: {} } },
		),
	};

	const client = await connectGatewayClient(runtime);
	try {
		const uriTemplate = defined(
			(await client.listResourceTemplates()).resourceTemplates[0],
		).uriTemplate;
		expect(uriTemplate).toBe(
			resourceTemplateAlias("a", "docs://project/{path}{?revision}"),
		);
		const uri = new UriTemplate(uriTemplate).expand({
			path: "folder/a b",
			revision: "a/b",
		});
		const res = await client.readResource({ uri });
		expect(reads).toEqual(["docs://project/folder%2Fa%20b?revision=a%2Fb"]);
		expect(defined(res.contents[0]).uri).toBe(
			resourceAlias("a", defined(reads[0])),
		);

		const sug = await client.complete({
			ref: { type: "ref/resource", uri: uriTemplate },
			argument: { name: "path", value: "" },
			context: { arguments: { revision: "main" } },
		});
		expect(sug.completion.values).toEqual(["public"]);
		expect(
			(
				await client.complete({
					ref: { type: "ref/prompt", name: alias("a", "review") },
					argument: { name: "language", value: "type" },
				})
			).completion.values,
		).toEqual(["typescript"]);

		const prompt = await client.getPrompt({ name: alias("a", "review") });
		expect(defined(prompt.messages[0]).content).toMatchObject({
			resource: {
				uri: resourceAlias("a", "docs://project/first?revision=main"),
			},
		});

		await expect(
			client.readResource({
				uri: new UriTemplate(uriTemplate).expand({
					path: "secret",
					revision: "main",
				}),
			}),
		).rejects.toThrow();
		rules.block.prompts.push("review");
		await expect(
			client.complete({
				ref: { type: "ref/prompt", name: alias("a", "review") },
				argument: { name: "language", value: "" },
			}),
		).rejects.toThrow();
		rules.block.resources.push("docs://project/{path}{?revision}");
		expect((await client.listResourceTemplates()).resourceTemplates).toEqual(
			[],
		);
	} finally {
		await client.close();
	}

	rules.block.resources = [];
	rules.full = true;
	const catalog = await inspect(
		{ ...runtime, admit: async () => {} },
		upstream,
	);
	expect(catalog.resources).toEqual([
		"docs://project/first?revision=main",
		"docs://project/second?revision=main",
		"docs://project/{path}{?revision}",
	]);
	expect(catalog.descriptions).toEqual([
		{
			capability: "resources",
			name: "docs://project/{path}{?revision}",
			description: "A document",
		},
	]);
});

function optionalTemplateFixture(
	status: number,
	method = "resources/templates/list",
	code = -32601,
	tools: {
		name: string;
		annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
	}[] = [{ name: "search" }],
) {
	const baseFetch = mockMcpFetch((s) => {
		s.setRequestHandler("tools/list", async () => ({
			tools: tools.map((t) => ({ ...t, inputSchema: { type: "object" } })),
		}));
		s.setRequestHandler("resources/list", async () => ({
			resources: [{ name: "Guide", uri: "docs://guide" }],
		}));
		s.setRequestHandler("prompts/list", async () => ({
			prompts: [{ name: "review" }],
		}));
	});
	const upstream = {
		id: "opt",
		label: "Cat",
		url: "https://fixture/mcp",
		transport: "http",
		headers: {},
		rules: [{ ...emptyRules(), full: true }],
	};
	const runtime: Runtime = {
		...gatewayRuntime(async (input, init) => {
			const req =
				typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			if (req?.method === method)
				return Response.json(
					{ jsonrpc: "2.0", id: req.id, error: { code, message: "err" } },
					{ status },
				);
			return baseFetch(input, init);
		}),
		connections: async () => [upstream],
	};
	return { runtime, upstream };
}

it.each([200, 400, 404, 501])(
	"tolerates unsupported optional templates under HTTP %i and surfaces hints",
	async (status) => {
		const { runtime, upstream } = optionalTemplateFixture(
			status,
			"resources/templates/list",
			-32601,
			[
				{ name: "read", annotations: { readOnlyHint: true } },
				{ name: "erase", annotations: { destructiveHint: true } },
				{ name: "plain" },
			],
		);
		const res = await inspect(runtime, upstream);
		expect(res.resources).toEqual(["docs://guide"]);
		expect(res.hints).toEqual([
			{ name: "read", readOnly: true },
			{ name: "erase", destructive: true },
		]);
	},
);

it.each([
	[401, "resources/templates/list", -32601],
	[500, "resources/templates/list", -32601],
	[501, "resources/list", -32601],
	[200, "resources/templates/list", -32603],
])("does not hide HTTP %i %s code %i", async (status, method, code) => {
	const { runtime, upstream } = optionalTemplateFixture(status, method, code);
	await expect(inspect(runtime, upstream)).rejects.toThrow();
});
