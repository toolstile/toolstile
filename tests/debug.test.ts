import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
	createMcpHandler,
	inputRequired,
	Server,
} from "@modelcontextprotocol/server";
import { expect, it } from "vitest";
import { boundedDebugPayload } from "../packages/gateway/src/debug";
import {
	alias,
	createMcpGateway,
	emptyRules,
	invoke,
	type Operation,
	type Runtime,
} from "../packages/gateway/src/index";
import { mockMcpFetch } from "./helpers";

it("bounds/redacts debug content and captures selected gateway calls without leaking headers", async () => {
	const value = boundedDebugPayload({
		arguments: {
			authorization: "Bearer auth",
			headers: { custom: "credential" },
			client_secret: "oauth secret",
			nested: { apiKey: "api secret" },
			text: "Bearer bearer-value access_token=token-value",
			huge: "é".repeat(100000),
		},
		result: { refresh_token: "refresh", cookie: "session", ok: true },
	});
	const json = JSON.stringify(value);
	for (const s of [
		"oauth secret",
		"credential",
		"api secret",
		"bearer-value",
		"token-value",
		'refresh"',
		'"session"',
	])
		expect(json).not.toContain(s);
	expect(value.truncated).toBe(true);
	expect(Buffer.byteLength(json)).toBeLessThanOrEqual(65536);

	const source = {
		id: "one",
		label: "Fixture",
		url: "http://fixture/mcp",
		transport: "http",
		headers: { Authorization: "Bearer transport-secret" },
		rules: [{ ...emptyRules(), full: true }],
	};
	const admitted: Operation[] = [],
		captured: { operation: Operation; payload: unknown }[] = [];
	const runtime: Runtime = {
		sessionKey: "capture:fixture",
		connections: async () => [source],
		admit: async (op) => {
			admitted.push(op);
		},
		record: async () => {},
		validateDestination: async () => {},
		fetch: mockMcpFetch(
			(s) =>
				s.setRequestHandler("tools/call", async () => ({
					content: [{ type: "text", text: "fixture result" }],
				})),
			{ capabilities: { tools: {} } },
		),
	};
	await invoke(
		runtime,
		source,
		"tools/call",
		"read",
		(c) => c.callTool({ name: "read", arguments: { text: "off" } }),
		"tools",
	);
	expect(captured).toEqual([]);
	runtime.capture = async (op) => async (payload) => {
		captured.push({ operation: op, payload });
	};
	await invoke(
		runtime,
		source,
		"tools/call",
		"read",
		(c) => c.callTool({ name: "read", arguments: { text: "selected" } }),
		"tools",
	);
	expect(captured).toHaveLength(1);
	expect(captured[0].operation.id).toBe(admitted.at(-1)?.id);
	expect(JSON.stringify(captured)).not.toContain("transport-secret");
});

it.each(["none", "tool", "rpc"])(
	"meters distinct modern follow-up requests with decoded %s outcome",
	async (failure) => {
		const handler = createMcpHandler(
			() => {
				const s = new Server(
					{ name: "modern-capture", version: "1" },
					{ capabilities: { tools: {} } },
				);
				s.setRequestHandler("tools/list", async () => ({
					tools: [{ name: "read", inputSchema: { type: "object" } }],
				}));
				s.setRequestHandler("tools/call", async (_r, ctx) => {
					if (!ctx.mcpReq.requestState())
						return inputRequired({
							inputRequests: { roots: inputRequired.listRoots() },
							requestState: "roots",
						});
					if (failure === "rpc") throw new Error("modern domain failure");
					return {
						content: [{ type: "text", text: "modern final result" }],
						isError: failure === "tool",
					};
				});
				return s;
			},
			{ legacy: "reject" },
		);
		const source = {
			id: "modern",
			label: "Modern",
			url: "https://fixture/mcp",
			transport: "http",
			headers: {},
			rules: [{ ...emptyRules(), full: true }],
		};
		const admitted: Operation[] = [],
			captured: unknown[] = [],
			recorded: { operation: Operation; outcome: string }[] = [];
		const runtime: Runtime = {
			sessionKey: "capture:modern",
			connections: async () => [source],
			admit: async (op) => {
				admitted.push(op);
			},
			record: async (operation, outcome) => {
				recorded.push({ operation, outcome });
			},
			validateDestination: async () => {},
			fetch: (i, init) => handler.fetch(new Request(i, init)),
			capture: async () => async (p) => {
				captured.push(p);
			},
		};
		const gateway = createMcpGateway();
		const client = new Client(
			{ name: "modern-agent", version: "1" },
			{
				capabilities: { roots: {} },
				versionNegotiation: { mode: { pin: "2026-07-28" } },
			},
		);
		client.setRequestHandler("roots/list", async () => ({ roots: [] }));
		try {
			await client.connect(
				new StreamableHTTPClientTransport(new URL("https://gateway/mcp"), {
					fetch: (i, init) => gateway.handle(new Request(i, init), runtime),
				}),
			);
			const work = client.callTool({
				name: alias(source.id, "read"),
				arguments: { text: "one logical call" },
			});
			if (failure === "rpc")
				await expect(work).rejects.toThrow("modern domain failure");
			else expect(JSON.stringify(await work)).toContain("modern final result");
			const toolReqs = admitted.filter((o) => o.method === "tools/call");
			expect(toolReqs).toHaveLength(2);
			expect(new Set(toolReqs.map((o) => o.id)).size).toBe(2);
			expect(captured).toHaveLength(failure === "rpc" ? 0 : 1);
			for (const [i, op] of toolReqs.entries())
				expect(recorded.find((r) => r.operation.id === op.id)?.outcome).toBe(
					i === 0 && failure !== "none" ? "upstream_error" : "forwarded",
				);
		} finally {
			await client.close();
			await gateway.close();
		}
	},
);

it("redacts long hostile strings in bounded time", () => {
	// A long user:password run without `@` once backtracked quadratically (about 30 s here).
	const hostile = `http://${"a:".repeat(200_000)}`;
	const started = performance.now();
	const value = boundedDebugPayload({
		arguments: { text: hostile },
		result: {
			link: "see https://user:hunter2@example.test/path",
			// A credential that starts inside the budget is still found and redacted.
			tail: `${"x".repeat(7_990)} https://me:${"p".repeat(3_000)}@host/`,
		},
	});
	expect(performance.now() - started).toBeLessThan(1_000);
	const json = JSON.stringify(value);
	expect(json).not.toContain("hunter2");
	expect(json).toContain("https://[redacted]@example.test/path");
	expect(json).not.toContain("pppp");
	expect(value.truncated).toBe(true);
});

it("drops a credential cut at the redaction margin after earlier redactions shrink the text", () => {
	// Three long tokens shrink once redacted, which would pull a URL cut at the end of
	// the redacted prefix back inside the budget with its password still readable.
	const tokens = Array.from(
		{ length: 3 },
		(_, index) => `access_token=${String(index).repeat(2_500)}&`,
	).join("");
	// The URL starts 40 characters before the redacted prefix ends, its `@` beyond it.
	const filler = "y".repeat(12_056 - tokens.length);
	const value = boundedDebugPayload({
		arguments: {},
		result: {
			text: `${tokens}${filler}https://admin:HUNTER2${"z".repeat(64)}@db/`,
		},
	});
	const json = JSON.stringify(value);
	expect(json).not.toContain("HUNTER2");
	expect(value.truncated).toBe(true);
});

it("drops a cut credential that redactions which lengthen the text push right", () => {
	// Short `code` values grow when redacted, moving the end of a cut credential right.
	const tokens = Array.from(
		{ length: 3 },
		(_, index) => `access_token=${String(index).repeat(2_500)}&`,
	).join("");
	const filler = "y".repeat(12_096 - 4_096 + 16 - tokens.length);
	const value = boundedDebugPayload({
		arguments: {},
		result: {
			text: `${tokens}${filler}https://admin:HUNTER2${"&code=a".repeat(580)}@db/`,
		},
	});
	expect(JSON.stringify(value)).not.toContain("HUNTER2");
	expect(value.truncated).toBe(true);
});
