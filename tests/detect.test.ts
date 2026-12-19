import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vitest";
import { connectionInput } from "../packages/api/src/contract";
import {
	connectionLabel,
	detectConnection,
	detectServerAddress,
} from "../packages/gateway/src/index";
import { serveFixture, startFixture, startOAuthHttpFixture } from "./helpers";

describe("connection detection", () => {
	let plain: Awaited<ReturnType<typeof startFixture>>;
	let oauth: Awaited<ReturnType<typeof startOAuthHttpFixture>>;
	let warn: MockInstance<typeof console.warn>;

	beforeAll(async () => {
		plain = await startFixture();
		oauth = await startOAuthHttpFixture();
	});
	afterAll(async () => {
		await plain.close();
		await oauth.close();
	});
	beforeEach(() => {
		warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	});
	afterEach(() => {
		try {
			for (const c of warn.mock.calls)
				expect(c).toEqual([
					"MCP connection probe failed",
					expect.stringMatching(/^[A-Za-z][\w ]*$/),
				]);
		} finally {
			warn.mockRestore();
		}
	});

	it("treats a Google API server that publishes sign-in as needing it, even when it answers without a token", async () => {
		const address = "https://gmailmcp.googleapis.com/mcp/v1";
		let resource = address;
		const metadataRequests: string[] = [];
		// MCP requests go to the tokenless fixture; the well-known document is served here.
		const send: typeof fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname.startsWith("/.well-known/")) {
				metadataRequests.push(url.href);
				return Response.json({
					resource,
					authorization_servers: ["https://accounts.google.com/"],
				});
			}
			return fetch(plain.url, init);
		};
		expect(await detectConnection({ url: address, fetch: send })).toEqual({
			transport: "http",
			authentication: "oauth",
			status: "authentication required",
		});
		expect(metadataRequests).toEqual([
			"https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1",
		]);
		// Metadata for another resource, a token or another host keeps the tokenless result.
		resource = "https://gmailmcp.googleapis.com/mcp/v2";
		expect(
			(await detectConnection({ url: address, fetch: send })).authentication,
		).toBe("headers");
		resource = address;
		expect(
			(
				await detectConnection({
					url: address,
					fetch: send,
					headers: { Authorization: "Bearer t" },
				})
			).authentication,
		).toBe("headers");
		metadataRequests.length = 0;
		expect(
			(
				await detectConnection({
					url: "https://mcp.optional-sign-in.example/mcp",
					fetch: send,
				})
			).authentication,
		).toBe("headers");
		expect(metadataRequests).toEqual([]);
	});

	it("detects HTTP, OAuth, auth headers, explicit settings, timeouts and unreachable endpoints", async () => {
		expect(
			connectionInput.parse({ url: "https://mcp.example.com/mcp" }),
		).toEqual({
			url: "https://mcp.example.com/mcp",
			transport: "auto",
			authentication: "auto",
			headers: {},
		});
		expect(await detectConnection({ url: plain.url, fetch })).toEqual({
			transport: "http",
			authentication: "headers",
			status: "reachable",
		});
		expect(plain.calls()).toBe(0);
		expect(await detectConnection({ url: oauth.url, fetch })).toEqual({
			transport: "http",
			authentication: "oauth",
			status: "authentication required",
		});
		expect(oauth.exchanges()).toBe(0);
		expect(
			await detectConnection({
				url: oauth.url,
				fetch,
				headers: { aUtHoRiZaTiOn: "Bearer wrong" },
			}),
		).toEqual({
			transport: "http",
			authentication: "headers",
			status: "needs attention",
			refused: true,
		});
		expect(
			await detectConnection({
				url: oauth.url,
				fetch,
				authentication: "headers",
			}),
		).toEqual({
			transport: "http",
			authentication: "headers",
			status: "needs attention",
			refused: true,
		});

		// Explicit transport + auth avoids network; explicit transport probes only that transport
		const noop = vi.fn<typeof fetch>();
		expect(
			await detectConnection({
				url: plain.url,
				fetch: noop,
				transport: "sse",
				authentication: "oauth",
			}),
		).toEqual({
			transport: "sse",
			authentication: "oauth",
			status: "authentication required",
		});
		expect(noop).not.toHaveBeenCalled();

		const m405 = vi.fn<typeof fetch>(
			async () => new Response(null, { status: 405 }),
		);
		expect(
			await detectConnection({ url: plain.url, fetch: m405, transport: "sse" }),
		).toEqual({
			transport: "sse",
			authentication: "headers",
			status: "needs attention",
		});
		expect(m405).toHaveBeenCalledTimes(1);

		const sse401 = vi.fn<typeof fetch>(
			async (i, init) =>
				new Response(null, {
					status: new Request(i, init).method === "GET" ? 401 : 405,
				}),
		);
		expect(await detectConnection({ url: plain.url, fetch: sse401 })).toEqual({
			transport: "sse",
			authentication: "oauth",
			status: "authentication required",
		});

		expect(
			await detectConnection({
				url: plain.url,
				fetch: async () => {
					throw new TypeError("unreachable");
				},
			}),
		).toEqual({
			transport: "http",
			authentication: "headers",
			status: "needs attention",
		});

		// Timeout aborts probe signals
		const signals: AbortSignal[] = [];
		expect(
			(
				await detectConnection({
					url: plain.url,
					timeoutMs: 80,
					fetch: async (_, init) => {
						if (init?.signal) signals.push(init.signal);
						return new Promise(() => {});
					},
				})
			).status,
		).toBe("needs attention");
		expect(signals.every((s) => s.aborted)).toBe(true);
	});

	it("falls back to legacy SSE with forwarded headers and closes stream", async () => {
		let events: ReadableStreamDefaultController<Uint8Array> | undefined,
			closed = false;
		const enc = new TextEncoder();
		const fx = await serveFixture(async (i, init) => {
			const req = new Request(i, init);
			expect(req.headers.get("x-fixture")).toBe("probe");
			if (req.method === "GET") {
				return new Response(
					new ReadableStream<Uint8Array>({
						start(c) {
							events = c;
							c.enqueue(enc.encode("event: endpoint\ndata: /messages\n\n"));
						},
						cancel() {
							closed = true;
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			if (new URL(req.url).pathname !== "/messages")
				return new Response(null, { status: 405 });
			const body = await req.json();
			if (body.method === "initialize")
				events?.enqueue(
					enc.encode(
						`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: body.params.protocolVersion, capabilities: {}, serverInfo: { name: "legacy", version: "1" } } })}\n\n`,
					),
				);
			return new Response(null, { status: 202 });
		});
		try {
			expect(
				await detectConnection({
					url: fx.url,
					fetch,
					headers: { "x-fixture": "probe" },
				}),
			).toEqual({
				transport: "sse",
				authentication: "headers",
				status: "reachable",
			});
			await vi.waitFor(() => expect(closed).toBe(true));
		} finally {
			await fx.close();
		}
	});

	it("probes /mcp and /sse for bare origins, preserves explicit paths/queries, and derives labels", async () => {
		const origin = new URL(plain.url).origin,
			paths: string[] = [];
		const send = vi.fn<typeof fetch>(async (i, init) => {
			const req = new Request(i, init),
				url = new URL(req.url);
			paths.push(url.pathname);
			return url.pathname === "/mcp"
				? fetch(req)
				: new Response("Not found", { status: 404 });
		});
		expect(await detectServerAddress({ url: origin, fetch: send })).toEqual({
			url: `${origin}/mcp`,
			transport: "http",
			authentication: "headers",
			status: "reachable",
		});
		expect(paths).not.toContain("/sse");

		const tried: string[] = [];
		const all404 = vi.fn<typeof fetch>(async (i, init) => {
			tried.push(new URL(new Request(i, init).url).pathname);
			return new Response("Not found", { status: 404 });
		});
		expect(
			await detectServerAddress({
				url: "https://mcp.example.test/",
				fetch: all404,
			}),
		).toEqual({
			url: "https://mcp.example.test/",
			transport: "http",
			authentication: "headers",
			status: "needs attention",
		});
		expect([...new Set(tried)]).toEqual(["/", "/mcp", "/sse"]);

		for (const u of [
			"https://mcp.example.test/v1",
			"https://mcp.example.test/?key=1",
		]) {
			all404.mockClear();
			expect((await detectServerAddress({ url: u, fetch: all404 })).url).toBe(
				u,
			);
			expect(
				all404.mock.calls.every(([i, init]) =>
					new Request(i, init).url.startsWith(u),
				),
			).toBe(true);
		}
		expect(
			await detectServerAddress({
				url: "https://mcp.example.test",
				fetch: async () => new Response(null, { status: 401 }),
			}),
		).toMatchObject({
			url: "https://mcp.example.test",
			status: "authentication required",
		});

		for (const [u, l] of [
			["https://www.example.com/mcp", "example.com"],
			["https://mcp.example.com/mcp", "example.com"],
			["http://127.0.0.1:4312/mcp?secret=hidden", "127.0.0.1:4312/mcp"],
			["http://[::1]:4312/mcp", "[::1]:4312/mcp"],
		])
			expect(connectionLabel(u)).toBe(l);
		expect(
			connectionLabel(`https://${"a".repeat(60)}.${"b".repeat(60)}.com/mcp`),
		).toHaveLength(100);
	});
});
