import {
	createMcpHandler,
	Server,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import {
	agentToolCatalog,
	emptyRules,
	type Operation,
	openUpstream,
	type Runtime,
	type Upstream,
	UpstreamUnavailableError,
} from "../packages/gateway/src/index";
import { defined } from "./assertions";

function fixture(modern: boolean, sse: boolean, failure: string) {
	const servers: Server[] = [];
	const server = () => {
		const s = new Server(
			{ name: "outcomes", version: "1" },
			{
				capabilities: {
					tools: {},
					resources: {},
					prompts: {},
					completions: {},
				},
			},
		);
		servers.push(s);
		const res = <T>(v: T): T => {
			if (failure === "rpc") throw new Error("original upstream failure");
			return v;
		};
		s.setRequestHandler("tools/list", async () => ({ tools: [] }));
		s.setRequestHandler("tools/call", async () =>
			res({
				content: [{ type: "text", text: "private result" }],
				isError: failure === "tool",
			}),
		);
		s.setRequestHandler("resources/read", async () =>
			res({ contents: [{ uri: "test://one", text: "private result" }] }),
		);
		s.setRequestHandler("prompts/get", async () =>
			res({
				messages: [
					{
						role: "user" as const,
						content: { type: "text" as const, text: "private result" },
					},
				],
			}),
		);
		s.setRequestHandler("completion/complete", async () =>
			res({ completion: { values: ["private result"] } }),
		);
		return s;
	};
	const handler = createMcpHandler(server, {
		legacy: "reject",
		responseMode: sse ? "sse" : "auto",
	});
	const source: Upstream = {
		id: "outcomes",
		label: "Fixture",
		url: "https://fixture/mcp",
		transport: "http",
		headers: {},
		rules: [{ ...emptyRules(), full: true }],
	};
	const admitted: Operation[] = [],
		recorded: { operation: Operation; outcome: string }[] = [];
	const runtime: Runtime = {
		connections: async () => [source],
		validateDestination: async () => {},
		admit: async (op) => {
			admitted.push(op);
		},
		record: async (operation, outcome) => {
			recorded.push({ operation, outcome });
		},
		fetch: async (input, init) => {
			const req = new Request(input, init);
			const method = JSON.parse(String(init?.body ?? "{}")).method;
			if (failure === "http" && method === "tools/call")
				return new Response("failure", { status: 503 });
			if (modern) return handler.fetch(req);
			if (method === "server/discover")
				return new Response(null, { status: 404 });
			if (req.method !== "POST") return new Response(null, { status: 405 });
			const s = server(),
				t = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: !sse,
				});
			await s.connect(t);
			return t.handleRequest(req);
		},
	};
	return {
		source,
		runtime,
		admitted,
		recorded,
		close: () => Promise.all(servers.map((s) => s.close())),
	};
}

describe("decoded gateway outcomes", () => {
	const cases = [
		[false, false, "tools/call", "none"],
		[false, false, "tools/call", "tool"],
		[false, false, "tools/call", "http"],
		[false, true, "resources/read", "rpc"],
		[true, false, "prompts/get", "none"],
		[true, false, "tools/call", "rpc"],
		[true, true, "completion/complete", "rpc"],
		[true, true, "tools/call", "tool"],
	] as const;

	it.each(cases)(
		"modern=%s sse=%s %s (%s)",
		async (modern, sse, method, failure) => {
			const f = fixture(modern, sse, failure);
			const client = await openUpstream(
				f.runtime,
				f.source,
				method,
				"read",
				"tools",
			);
			try {
				const work =
					method === "tools/call"
						? client.callTool({ name: "read" })
						: method === "resources/read"
							? client.readResource({ uri: "test://one" })
							: method === "prompts/get"
								? client.getPrompt({ name: "read" })
								: client.complete({
										ref: { type: "ref/prompt", name: "read" },
										argument: { name: "x", value: "x" },
									});
				if (failure === "rpc" || failure === "http")
					await expect(work).rejects.toThrow();
				else await work;
				expect(f.admitted).toHaveLength(1);
				expect(f.recorded).toEqual([
					{
						operation: f.admitted[0],
						outcome: failure === "none" ? "forwarded" : "upstream_error",
					},
				]);
				expect(JSON.stringify(f.recorded)).not.toContain("private result");
			} finally {
				await client.close();
				await f.close();
			}
		},
	);

	it.each([
		[false, false],
		[true, true],
	] as const)(
		"defers recording across 401 retry & handles revoked retry (modern=%s sse=%s)",
		async (modern, sse) => {
			const f = fixture(modern, sse, "rpc");
			let attempts = 0,
				release!: () => void,
				headers!: () => void;
			const gate = new Promise<void>((r) => {
					release = r;
				}),
				received = new Promise<void>((r) => {
					headers = r;
				});
			const wireIds: unknown[] = [],
				baseFetch = defined(f.runtime.fetch);
			f.source.authProvider = {
				token: async () => "synthetic",
				onUnauthorized: async () => {},
			};
			f.runtime.fetch = async (input, init) => {
				const body = JSON.parse(String(init?.body ?? "{}"));
				if (body.method !== "tools/call") return baseFetch(input, init);
				wireIds.push(body.id);
				if (++attempts === 1) return new Response(null, { status: 401 });
				const res = await baseFetch(input, init),
					reader = defined(res.body).getReader();
				return new Response(
					new ReadableStream({
						async pull(c) {
							headers();
							await gate;
							const ch = await reader.read();
							if (ch.done) c.close();
							else c.enqueue(ch.value);
						},
						cancel: (r) => reader.cancel(r),
					}),
					{ status: res.status, headers: res.headers },
				);
			};
			const client = await openUpstream(
				f.runtime,
				f.source,
				"tools/call",
				"read",
				"tools",
			);
			try {
				const rej = expect(client.callTool({ name: "read" })).rejects.toThrow(
					"original upstream failure",
				);
				await received;
				expect(f.recorded).toEqual([]);
				expect(f.admitted).toHaveLength(2);
				expect(f.admitted[0].id).toBe(f.admitted[1].id);
				expect(wireIds[0]).toBe(wireIds[1]);
				release();
				await rej;
				expect(f.recorded).toEqual([
					{ operation: f.admitted[0], outcome: "upstream_error" },
				]);
			} finally {
				release();
				await client.close();
				await f.close();
			}

			// Denied retry after 401 revocation
			const f2 = fixture(modern, sse, "none");
			let revoked = false,
				calls = 0;
			const send2 = defined(f2.runtime.fetch);
			f2.source.authProvider = {
				token: async () => "synthetic",
				onUnauthorized: async () => {
					revoked = true;
				},
			};
			f2.runtime.admit = async (op) => {
				f2.admitted.push(op);
				if (revoked) throw new Error("authorization revoked");
			};
			f2.runtime.fetch = async (i, init) =>
				JSON.parse(String(init?.body ?? "{}")).method === "tools/call"
					? (calls++, new Response(null, { status: 401 }))
					: send2(i, init);
			const c2 = await openUpstream(
				f2.runtime,
				f2.source,
				"tools/call",
				"read",
				"tools",
			);
			try {
				await expect(c2.callTool({ name: "read" })).rejects.toThrow(
					"authorization revoked",
				);
				expect(calls).toBe(1);
				expect(f2.recorded).toEqual([
					{ operation: f2.admitted[1], outcome: "denied" },
				]);
			} finally {
				await c2.close();
				await f2.close();
			}
		},
	);

	it("preserves domain rejection when recording fails and records unreachable upstreams without admitting", async () => {
		const f = fixture(true, false, "rpc");
		f.runtime.record = async () => {
			throw new Error("recording failed");
		};
		const c = await openUpstream(
			f.runtime,
			f.source,
			"tools/call",
			"read",
			"tools",
		);
		try {
			await expect(c.callTool({ name: "read" })).rejects.toThrow(
				"original upstream failure",
			);
		} finally {
			await c.close();
			await f.close();
		}

		const f2 = fixture(true, false, "none");
		f2.runtime.fetch = async () => {
			throw new TypeError("fetch failed", {
				cause: Object.assign(new Error("timeout"), {
					code: "UND_ERR_CONNECT_TIMEOUT",
				}),
			});
		};
		try {
			await expect(
				agentToolCatalog(f2.runtime, f2.source),
			).rejects.toBeInstanceOf(UpstreamUnavailableError);
			expect(f2.admitted).toEqual([]);
			expect(f2.recorded).toEqual([
				{
					operation: expect.objectContaining({
						connectionId: "outcomes",
						method: "initialize",
					}),
					outcome: "upstream_error",
				},
			]);
		} finally {
			await f2.close();
		}
	});
});
