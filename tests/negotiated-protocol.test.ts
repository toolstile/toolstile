import { randomUUID } from "node:crypto";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createMcpGateway,
	emptyRules,
	type Runtime,
	type Upstream,
} from "../packages/gateway/src/index";
import { mockMcpFetch } from "./helpers";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
});

const configure = (server: Server) => {
	server.setRequestHandler("tools/list", async () => ({
		tools: [{ name: "echo", inputSchema: { type: "object" } }],
	}));
	server.setRequestHandler("tools/call", async () => ({
		content: [{ type: "text", text: "done" }],
	}));
};
/** Speaks only the earlier revision; refuses anything sent without its handshake, as a server
 * with sessions does. */
function earlier(): typeof fetch {
	const answer = mockMcpFetch(configure, { capabilities: { tools: {} } });
	return async (input, init) =>
		new Headers(init?.headers).get("mcp-protocol-version") === "2026-07-28"
			? Response.json(
					{
						jsonrpc: "2.0",
						id: null,
						error: { code: -32000, message: "Server not initialized" },
					},
					{ status: 400 },
				)
			: answer(input, init);
}
/** Speaks only the current revision. */
function current(prompts = false): typeof fetch {
	const handler = createMcpHandler(
		() => {
			const server = new Server(
				{ name: "current", version: "1" },
				{ capabilities: { tools: {}, ...(prompts ? { prompts: {} } : {}) } },
			);
			configure(server);
			if (prompts)
				server.setRequestHandler("prompts/list", async () => ({
					prompts: [{ name: "review" }],
				}));
			return server;
		},
		{ legacy: "reject" },
	);
	return (input, init) => handler.fetch(new Request(input as string, init));
}

/** One connection whose server can be replaced, and the agents that use it. */
function setup(server: typeof fetch) {
	const state = { server, headers: {} as Record<string, string> };
	const sent: string[] = [],
		outcomes: string[] = [];
	const source = (): Upstream => ({
		id: "a",
		namespace: "docs",
		label: "Docs",
		url: "http://fixture/mcp",
		transport: "http",
		headers: state.headers,
		rules: [{ ...emptyRules(), full: true }],
	});
	const owner = randomUUID();
	const gateway = createMcpGateway();
	cleanups.push(() => gateway.close());
	return {
		state,
		outcomes,
		/** The JSON-RPC methods sent upstream since the last look. */
		sent: () => sent.splice(0),
		async agent(name = "one") {
			const runtime: Runtime = {
				sessionKey: `${owner}:${name}`,
				connections: async () => [source()],
				admit: async () => {},
				record: async ({ method }, outcome) => {
					outcomes.push(`${method} ${outcome}`);
				},
				validateDestination: async () => {},
				fetch: async (input, init) => {
					if (typeof init?.body === "string")
						sent.push(JSON.parse(init.body).method);
					return state.server(input, init);
				},
			};
			const client = new Client(
				{ name, version: "1" },
				{ versionNegotiation: { mode: { pin: "2026-07-28" } } },
			);
			await client.connect(
				new StreamableHTTPClientTransport(new URL("http://gateway/mcp"), {
					fetch: (input, init) =>
						gateway.handle(new Request(input, init), runtime),
				}),
			);
			cleanups.push(() => client.close());
			return client;
		},
	};
}
const echo = { name: "docs__echo", arguments: {} };
const handshake = ["initialize", "notifications/initialized"];

describe("the protocol revision a server last agreed on", () => {
	it.each([
		["2025-11-25", earlier, [...handshake, "tools/call"]],
		["2026-07-28", current, ["tools/call"]],
	] as const)(
		"is reused by the same agent and connection only (%s)",
		async (_revision, server, warm) => {
			const upstream = setup(server());
			const cold = ["server/discover", ...warm];
			const one = await upstream.agent();
			await one.callTool(echo);
			expect(upstream.sent()).toEqual(cold);
			await one.callTool(echo);
			expect(upstream.sent()).toEqual(warm);
			await (await upstream.agent("two")).callTool(echo);
			expect(upstream.sent()).toEqual(cold);
			upstream.state.headers = { Authorization: "Bearer other" };
			await one.callTool(echo);
			expect(upstream.sent()).toEqual(cold);
			vi.useFakeTimers({ toFake: ["Date"] });
			await one.callTool(echo);
			expect(upstream.sent()).toEqual(warm);
			vi.setSystemTime(Date.now() + 10 * 60_000);
			await one.callTool(echo);
			expect(upstream.sent()).toEqual(cold);
		},
	);

	it("is asked for again when the server drops the earlier revision", async () => {
		const upstream = setup(earlier());
		const client = await upstream.agent();
		await client.callTool(echo);
		upstream.sent();
		upstream.state.server = current();
		const result = await client.callTool(echo);
		expect(result.content).toEqual([{ type: "text", text: "done" }]);
		// Nothing was sent twice: the refused handshake came before the call.
		expect(upstream.sent()).toEqual([
			"initialize",
			"server/discover",
			"tools/call",
		]);
		expect(upstream.outcomes).toEqual([
			"tools/call forwarded",
			"tools/call forwarded",
		]);
	});

	it("is asked for again after the server drops the current revision, without sending a call twice", async () => {
		const upstream = setup(current());
		const client = await upstream.agent();
		await client.callTool(echo);
		upstream.sent();
		upstream.state.server = earlier();
		await expect(client.callTool(echo)).rejects.toThrow("not initialized");
		expect(upstream.sent()).toEqual(["tools/call"]);
		const result = await client.callTool(echo);
		expect(result.content).toEqual([{ type: "text", text: "done" }]);
		expect(upstream.sent()).toEqual([
			"server/discover",
			...handshake,
			"tools/call",
		]);
	});

	it("does not hide what the server has added since", async () => {
		const upstream = setup(current());
		const client = await upstream.agent();
		await client.listTools();
		expect((await client.listPrompts()).prompts).toEqual([]);
		upstream.state.server = current(true);
		expect((await client.listPrompts()).prompts).toHaveLength(1);
	});

	it.each(["supportedVersions", "capabilities"])(
		"is not kept when the server's answer has large %s",
		async (field) => {
			const server = current();
			const upstream = setup(async (input, init) => {
				const response = await server(input, init);
				if (JSON.parse(String(init?.body)).method !== "server/discover")
					return response;
				const answer = await response.json();
				const large = "x".repeat(16 * 1024);
				if (field === "capabilities")
					answer.result.capabilities.experimental = { [large]: {} };
				else answer.result.supportedVersions.push(large);
				return Response.json(answer);
			});
			const client = await upstream.agent();
			await client.callTool(echo);
			upstream.sent();
			await client.callTool(echo);
			expect(upstream.sent()).toEqual(["server/discover", "tools/call"]);
		},
	);

	it("does not make a server that is down answer twice", async () => {
		const upstream = setup(earlier());
		const client = await upstream.agent();
		await client.callTool(echo);
		upstream.sent();
		upstream.outcomes.length = 0;
		upstream.state.server = async () => new Response(null, { status: 503 });
		await expect(client.callTool(echo)).rejects.toThrow();
		expect(upstream.sent()).toEqual(["initialize"]);
		expect(upstream.outcomes).toEqual(["initialize upstream_error"]);
	});
});
