import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpGateway, type Runtime } from "../packages/gateway/src/index";

const runtime: Runtime = {
	sessionKey: "owner:keepalive-agent",
	connections: async () => [],
	admit: async () => {},
	record: async () => {},
	validateDestination: async () => {},
};
const protocol = "2025-11-25";

describe("SDK keepalive behavior through gateway stream wrapping", () => {
	afterEach(() => vi.useRealTimers());

	it("sends keepalive comments inside proxy idle limits and stops on close", async () => {
		const gateway = createMcpGateway();
		try {
			const init = await gateway.handle(
				new Request("https://gateway/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						"MCP-Protocol-Version": protocol,
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: protocol,
							capabilities: {},
							clientInfo: { name: "keepalive", version: "1" },
						},
					}),
				}),
				runtime,
			);
			expect(init.status).toBe(200);
			expect(init.headers.get("cache-control")).toBe("no-cache, no-transform");
			expect(init.headers.get("x-accel-buffering")).toBe("no");
			await init.text();
			const headers = {
				"MCP-Protocol-Version": protocol,
				"Mcp-Session-Id": init.headers.get("mcp-session-id")!,
			};
			expect(
				(
					await gateway.handle(
						new Request("https://gateway/mcp", {
							method: "POST",
							headers: {
								...headers,
								"Content-Type": "application/json",
								Accept: "application/json, text/event-stream",
							},
							body: JSON.stringify({
								jsonrpc: "2.0",
								method: "notifications/initialized",
							}),
						}),
						runtime,
					)
				).status,
			).toBe(202);

			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			const stream = await gateway.handle(
				new Request("https://gateway/mcp", {
					headers: { ...headers, Accept: "text/event-stream" },
				}),
				runtime,
			);
			expect(stream.status).toBe(200);
			expect(stream.headers.has("connection")).toBe(false);
			const reader = stream.body!.getReader(),
				dec = new TextDecoder();
			expect(vi.getTimerCount()).toBe(1);
			for (let tick = 0; tick < 7; tick++) {
				const next = reader.read();
				await vi.advanceTimersByTimeAsync(15_000);
				expect(dec.decode((await next).value)).toBe(": keepalive\n\n");
			}
			await reader.cancel();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
			await gateway.close();
		}
	});
});
