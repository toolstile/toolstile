import { expect, it } from "vitest";
import {
	alias,
	emptyRules,
	type Operation,
} from "../packages/gateway/src/index";
import { connectGatewayClient, gatewayRuntime, mockMcpFetch } from "./helpers";

it("forwards permitted tools/resources/prompts and rejects cached blocked names", async () => {
	const rules = {
		...emptyRules(),
		full: true,
		block: { tools: ["delete"], resources: [], prompts: [] },
	};
	const operations: Operation[] = [];
	let calls = 0,
		reservations = 0;
	const client = await connectGatewayClient(
		gatewayRuntime(
			mockMcpFetch((s) => {
				s.setRequestHandler("tools/list", async () => ({
					tools: [
						{ name: "read", inputSchema: { type: "object" } },
						{ name: "delete", inputSchema: { type: "object" } },
					],
				}));
				s.setRequestHandler("tools/call", async (req) => {
					calls++;
					return { content: [{ type: "text", text: req.params.name }] };
				});
				s.setRequestHandler("resources/list", async () => ({
					resources: [{ uri: "test://doc", name: "Document" }],
				}));
				s.setRequestHandler("resources/read", async () => ({
					contents: [{ uri: "test://doc", text: "hello" }],
				}));
				s.setRequestHandler("prompts/list", async () => ({
					prompts: [{ name: "review" }],
				}));
				s.setRequestHandler("prompts/get", async () => ({
					messages: [
						{ role: "user", content: { type: "text", text: "review" } },
					],
				}));
			}),
			{
				connections: async () => [
					{
						id: "a",
						label: "Fixture",
						url: "http://fixture/mcp",
						transport: "http",
						headers: {},
						rules: [rules],
					},
				],
				admit: async (op) => {
					operations.push(op);
					reservations++;
				},
			},
		),
	);
	try {
		expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
			alias("a", "read"),
		]);
		expect(
			(await client.callTool({ name: alias("a", "read"), arguments: {} }))
				.content,
		).toEqual([{ type: "text", text: "read" }]);
		await expect(
			client.callTool({ name: alias("a", "delete"), arguments: {} }),
		).rejects.toThrow();
		expect(calls).toBe(1);
		const resources = await client.listResources();
		expect(
			(await client.readResource({ uri: resources.resources[0].uri }))
				.contents[0],
		).toMatchObject({ text: "hello" });
		const prompts = await client.listPrompts();
		expect(
			(await client.getPrompt({ name: prompts.prompts[0].name })).messages,
		).toHaveLength(1);
		expect(reservations).toBeGreaterThanOrEqual(8);
		expect(
			operations.filter((op) => !op.maintenance).map((op) => op.method),
		).toEqual([
			"tools/list",
			"tools/list",
			"tools/call",
			"resources/list",
			"resources/read",
			"prompts/list",
			"prompts/list",
			"prompts/get",
		]);
	} finally {
		await client.close();
	}
});
