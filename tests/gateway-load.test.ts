import { expect, it } from "vitest";
import {
	alias,
	emptyRules,
	type Operation,
} from "../packages/gateway/src/index";
import { connectGatewayClient, gatewayRuntime, mockMcpFetch } from "./helpers";

it("keeps concurrent agent results, blocks and operation identities isolated", async () => {
	const count = 24,
		rounds = 3,
		ids = new Set<string>();
	let active = 0,
		peak = 0,
		calls = 0;
	await Promise.all(
		Array.from({ length: count }, async (_, i) => {
			const owner = `synthetic-${i}`;
			const rules = {
				...emptyRules(),
				full: true,
				block: { tools: ["delete"], resources: [], prompts: [] },
			};
			const ops: Operation[] = [];
			const client = await connectGatewayClient(
				gatewayRuntime(
					mockMcpFetch(
						(s) => {
							s.setRequestHandler("tools/list", async () => ({
								tools: ["read", "delete"].map((name) => ({
									name,
									inputSchema: { type: "object" as const },
								})),
							}));
							s.setRequestHandler("tools/call", async (req) => {
								expect(req.params.name).toBe("read");
								active++;
								peak = Math.max(peak, active);
								calls++;
								await new Promise((r) => setTimeout(r, 5));
								active--;
								return { content: [{ type: "text", text: owner }] };
							});
						},
						{ capabilities: { tools: {} } },
					),
					{
						sessionKey: owner,
						connections: async () => [
							{
								id: "fixture",
								label: "Fixture",
								url: "https://fixture.invalid/mcp",
								transport: "http",
								headers: {},
								rules: [rules],
							},
						],
						admit: async (op) => {
							expect(ids.has(op.id)).toBe(false);
							ids.add(op.id);
							ops.push(op);
						},
					},
				),
			);
			try {
				expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
					alias("fixture", "read"),
				]);
				for (let r = 0; r < rounds; r++)
					expect(
						(
							await client.callTool({
								name: alias("fixture", "read"),
								arguments: {},
							})
						).content,
					).toEqual([{ type: "text", text: owner }]);
				const before = ops.length;
				await expect(
					client.callTool({ name: alias("fixture", "delete"), arguments: {} }),
				).rejects.toThrow();
				expect(ops).toHaveLength(before);
			} finally {
				await client.close();
			}
		}),
	);
	expect(calls).toBe(count * rounds);
	expect(peak).toBeGreaterThan(1);
	expect(active).toBe(0);
}, 30_000);
