import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	authorizeUpstream,
	createDestinationPolicy,
	createMcpGateway,
	emptyRules,
	fetchWithoutRedirects,
	inspect,
	invoke,
	type Runtime,
	type Upstream,
	UpstreamOAuthProvider,
	UpstreamUnavailableError,
} from "../packages/gateway/src/index";
import { upstreamLimits } from "../packages/gateway/src/limits";

const defaults = { ...upstreamLimits };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	Object.assign(upstreamLimits, defaults);
});

type Message = {
	id?: number;
	method?: string;
	params?: {
		name?: string;
		cursor?: string;
		_meta?: { progressToken?: number };
	};
};
type Reply = {
	message: Message;
	response: ServerResponse;
	/** One JSON-RPC message as a server-sent event. */
	event(value: object, id?: string): string;
	result(value: object): object;
	progress(progress: number): object;
	/** Asks the agent for its roots over this answer's stream and waits for the reply. */
	askRoots(): Promise<void>;
};
const kib = 1024;
const text = (bytes: number) => ({
	content: [{ type: "text", text: "x".repeat(bytes) }],
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A legacy MCP server on loopback whose tool calls and lists the test answers by hand. */
async function upstreamServer(
	answers: Record<string, (reply: Reply) => unknown>,
	transport: "http" | "sse" = "http",
) {
	const requests: string[] = [];
	const methods: (string | undefined)[] = [];
	/** What happened to each answer: read to its end, or cut off by the gateway. */
	const ended: ("finished" | "cut off")[] = [];
	let stream: ServerResponse | undefined;
	let answered = () => {};
	const events = { "content-type": "text/event-stream" };
	async function handle(request: IncomingMessage, response: ServerResponse) {
		requests.push(`${request.method} ${request.url}`);
		if (request.method === "GET" && transport === "sse") {
			stream = response;
			response.writeHead(200, events);
			response.on("close", () => ended.push("cut off"));
			if (answers.endpoint) {
				const beat = setInterval(() => response.write(": keepalive\n\n"), 20);
				response.on("close", () => clearInterval(beat));
				return;
			}
			response.write("event: endpoint\ndata: /messages\n\n");
			return;
		}
		if (request.method === "GET" && answers.resume) {
			await answers.resume({ response } as Reply);
			return;
		}
		if (request.method !== "POST") {
			response.writeHead(405).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const message = JSON.parse(Buffer.concat(chunks).toString()) as Message;
		methods.push(message.method);
		if (message.id === undefined || message.method === undefined) {
			response.writeHead(202).end();
			if (message.id !== undefined) answered();
			return;
		}
		const wrap = (value: object) => ({ jsonrpc: "2.0", ...value });
		const result = (value: object) => wrap({ id: message.id, result: value });
		const event = (value: object, id?: string) =>
			`${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
		const name = message.params?.name ?? message.method ?? "";
		const plain =
			message.method === "initialize" && !answers.initialize
				? result({
						protocolVersion: "2025-11-25",
						capabilities: {
							tools: {},
							...(answers["resources/list"] ? { resources: {} } : {}),
						},
						serverInfo: { name: "limits", version: "1" },
					})
				: answers[name]
					? undefined
					: wrap({
							id: message.id,
							error: { code: -32601, message: "Method not found" },
						});
		let target = response;
		if (transport === "sse" && stream) {
			response.writeHead(202).end();
			target = stream;
			if (plain) target.write(event(plain));
		} else if (plain)
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(plain));
		if (plain) return;
		if (transport === "http")
			response.on("close", () =>
				ended.push(response.writableFinished ? "finished" : "cut off"),
			);
		await answers[name]({
			message,
			response: target,
			event,
			result,
			progress: (progress) =>
				wrap({
					method: "notifications/progress",
					params: {
						progressToken: message.params?._meta?.progressToken,
						progress,
					},
				}),
			askRoots: () =>
				new Promise((resolve) => {
					answered = resolve;
					target.write(event(wrap({ id: 900, method: "roots/list" })));
				}),
		});
	}
	const url = await listen((request, response) => {
		void handle(request, response).catch(() => response.destroy());
	});
	const source: Upstream = {
		id: "a",
		namespace: "limits",
		label: "Limits",
		url: `${url}/mcp`,
		transport,
		headers: {},
		rules: [{ ...emptyRules(), full: true }],
	};
	const outcomes: string[] = [];
	const runtime: Runtime = {
		sessionKey: "owner:agent",
		connections: async () => [source],
		admit: async () => {},
		record: async (operation, outcome) => {
			outcomes.push(`${operation.method} ${outcome}`);
		},
		...policy(),
	};
	return { source, runtime, requests, methods, ended, outcomes };
}
function policy() {
	const { fetch, validateDestination } = createDestinationPolicy({
		allowPrivateNetworks: true,
	});
	return { fetch, validateDestination };
}
async function listen(handle: Parameters<typeof createServer>[1]) {
	const server: Server = createServer(handle);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => {
		server.closeAllConnections();
		return new Promise((resolve) => server.close(resolve));
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function agent(
	runtime: Runtime,
	protocol: "legacy" | "modern",
	options: Parameters<typeof createMcpGateway>[0] = {},
) {
	const gateway = createMcpGateway(options);
	const client = new Client(
		{ name: "agent", version: "1" },
		{
			capabilities: { roots: {} },
			versionNegotiation: {
				mode: protocol === "legacy" ? "legacy" : { pin: "2026-07-28" },
			},
		},
	);
	client.setRequestHandler("roots/list", async () => ({ roots: [] }));
	await client.connect(
		new StreamableHTTPClientTransport(new URL("https://gateway/mcp"), {
			fetch: (input, init) => gateway.handle(new Request(input, init), runtime),
		}),
	);
	cleanups.push(async () => {
		await client.close();
		await gateway.close();
	});
	return client;
}

describe("time limits on upstream calls", () => {
	const events = { "content-type": "text/event-stream" };
	/** Reports progress every 50 ms for `steps` reports, asks the agent a question, then answers. */
	const working =
		(steps: number) =>
		async ({ response, event, progress, result, askRoots }: Reply) => {
			response.writeHead(200, events);
			for (let step = 1; step <= steps && !response.destroyed; step++) {
				response.write(event(progress(step)));
				await pause(50);
			}
			await askRoots();
			response.end(event(result(text(4))));
		};

	it.each(["legacy", "modern"] as const)(
		"lets a %s agent's call outlive the idle limit while it reports progress, and ends a silent one",
		async (protocol) => {
			upstreamLimits.callIdleMs = 600;
			const upstream = await upstreamServer({
				working: working(24),
				silent: ({ response }) => {
					response.writeHead(200, events);
					response.write(": waiting\n\n");
				},
			});
			// The time an agent has to answer a question does not cut a running call short.
			const client = await agent(upstream.runtime, protocol, {
				continuationMs: 500,
			});
			const progress: number[] = [];
			const started = Date.now();
			const result = await client.callTool(
				{ name: "limits__working" },
				{ onprogress: (update) => progress.push(update.progress) },
			);
			expect(result.content).toEqual(text(4).content);
			expect(Date.now() - started).toBeGreaterThan(1_100);
			expect(progress).toContain(24);

			await expect(client.callTool({ name: "limits__silent" })).rejects.toThrow(
				"Request timed out",
			);
			await vi.waitFor(() =>
				expect(upstream.ended).toEqual(["finished", "cut off"]),
			);
		},
	);

	it.each(["legacy", "modern"] as const)(
		"ends a %s agent's call at the total limit however often it reports progress",
		async (protocol) => {
			Object.assign(upstreamLimits, { callIdleMs: 300, callTotalMs: 600 });
			const upstream = await upstreamServer({ working: working(1_000) });
			const client = await agent(upstream.runtime, protocol);
			await expect(
				client.callTool({ name: "limits__working" }),
			).rejects.toThrow("The server did not finish within");
			await vi.waitFor(() => expect(upstream.ended).toEqual(["cut off"]));
			expect(upstream.outcomes).toContain("tools/call upstream_error");
		},
	);
});

it("ends an event-stream connection that never names its endpoint", async () => {
	upstreamLimits.answerMs = 300;
	const upstream = await upstreamServer({ endpoint: () => {} }, "sse");
	await expect(
		invoke(
			upstream.runtime,
			upstream.source,
			"tools/list",
			undefined,
			(client) => client.listTools(),
		),
	).rejects.toThrow("The server did not finish within 0.3 seconds");
	await vi.waitFor(() => expect(upstream.ended).toEqual(["cut off"]));
});

describe("size limits on upstream responses", () => {
	const limit = 64 * kib;
	const json = { "content-type": "application/json" };
	const events = { "content-type": "text/event-stream" };
	const tooLarge = "larger than 65536 bytes";
	/** Keeps sending until the gateway hangs up, so reading it whole would never end. */
	async function flood(response: ServerResponse) {
		while (!response.destroyed) {
			response.write("x".repeat(16 * kib));
			await pause(1);
		}
	}
	const oversized: Record<string, (reply: Reply) => unknown> = {
		"a JSON body": ({ response }) => {
			response.writeHead(200, json);
			response.write('{"jsonrpc":"2.0","result":"');
			return flood(response);
		},
		"a compressed body": ({ response, result }) => {
			const body = gzipSync(JSON.stringify(result(text(8 * 1024 * kib))));
			expect(body.byteLength).toBeLessThan(limit);
			response.writeHead(200, { ...json, "content-encoding": "gzip" });
			// Left open: only the decompressed size can end the call.
			response.write(body);
		},
		"an event-stream message": ({ response }) => {
			response.writeHead(200, events);
			response.write("data: ");
			return flood(response);
		},
		"a resumable event stream": ({ response }) => {
			response.writeHead(200, events);
			response.write("retry: 1\nid: one\ndata:\n\ndata: ");
			return flood(response);
		},
		"an error body": ({ response }) => {
			response.writeHead(500, events);
			return flood(response);
		},
	};

	it.each(Object.keys(oversized))(
		"stops reading %s at the limit and closes the connection",
		async (kind) => {
			upstreamLimits.messageBytes = limit;
			const upstream = await upstreamServer({ large: oversized[kind] });
			const client = await agent(upstream.runtime, "legacy");
			await expect(client.callTool({ name: "limits__large" })).rejects.toThrow(
				tooLarge,
			);
			await vi.waitFor(() => expect(upstream.ended).toContain("cut off"));
			expect(upstream.outcomes).toContain("tools/call upstream_error");
		},
	);

	it.each(["server/discover", "initialize"])(
		"fails at once when the answer to %s is too large",
		async (method) => {
			upstreamLimits.messageBytes = limit;
			const upstream = await upstreamServer({
				[method]: oversized["a resumable event stream"],
				resume: oversized["a resumable event stream"],
			});
			await expect(
				invoke(
					upstream.runtime,
					upstream.source,
					"tools/list",
					undefined,
					(client) => client.listTools(),
				),
			).rejects.toThrow(/^The server's response is larger than 65536 bytes/);
			await vi.waitFor(() => expect(upstream.ended).toEqual(["cut off"]));
			// The stream asked to be resumed after 1 ms; nothing may do so.
			const sent = upstream.requests.length;
			await pause(150);
			expect(upstream.requests).toHaveLength(sent);
		},
	);

	it("fails a call on a legacy SSE connection whose stream sends too large a message", async () => {
		upstreamLimits.messageBytes = limit;
		const upstream = await upstreamServer(
			{
				large: ({ response }) => {
					response.write("data: ");
					return flood(response);
				},
			},
			"sse",
		);
		const client = await agent(upstream.runtime, "legacy");
		await expect(client.callTool({ name: "limits__large" })).rejects.toThrow(
			tooLarge,
		);
		await vi.waitFor(() => expect(upstream.ended).toEqual(["cut off"]));
		await pause(50);
		expect(
			upstream.requests.filter((request) => request.startsWith("GET")),
		).toHaveLength(1);
	});

	it.each(["http", "sse"] as const)(
		"keeps an event stream open past the limit in total (%s)",
		async (transport) => {
			upstreamLimits.messageBytes = limit;
			const upstream = await upstreamServer(
				{
					chatty: async ({ response, event, progress, result }) => {
						if (transport === "http") response.writeHead(200, events);
						// Every line ending the format allows, each split across two writes.
						for (const [step, ending] of ["\n", "\r", "\r\n"].entries())
							for (let part = 0; part < 4; part++) {
								response.write(`: ${"x".repeat(40 * kib)}${ending[0]}`);
								response.write(`${ending.slice(1)}${ending}`);
								response.write(event(progress(step * 4 + part)));
								await pause(1);
							}
						response.write(event(result(text(4))));
						if (transport === "http") response.end();
					},
				},
				transport,
			);
			const client = await agent(upstream.runtime, "legacy");
			const result = await client.callTool({ name: "limits__chatty" });
			expect(result.content).toEqual(text(4).content);
		},
	);

	it("accepts a result just under the limit", async () => {
		upstreamLimits.messageBytes = limit;
		const upstream = await upstreamServer({
			fits: ({ response, result }) => {
				response
					.writeHead(200, json)
					.end(JSON.stringify(result(text(limit - 200))));
			},
		});
		const client = await agent(upstream.runtime, "legacy");
		const result = await client.callTool({ name: "limits__fits" });
		expect(result.content).toEqual(text(limit - 200).content);
	});

	/** Endless pages of 20 KiB, or `last` of them. */
	const pages =
		(kind: "tools" | "resources", last = Number.POSITIVE_INFINITY) =>
		({ message, response, result }: Reply) => {
			const page = Number(message.params?.cursor ?? 1);
			const name = `${kind}${page}`;
			const item = { name, description: "x".repeat(20 * kib) };
			response.writeHead(200, json).end(
				JSON.stringify(
					result({
						[kind]: [
							kind === "tools"
								? { ...item, inputSchema: { type: "object" } }
								: { ...item, uri: `docs://${name}` },
						],
						...(page < last ? { nextCursor: String(page + 1) } : {}),
					}),
				),
			);
		};

	it("counts each list on its own", async () => {
		upstreamLimits.messageBytes = limit;
		const upstream = await upstreamServer({
			"tools/list": pages("tools", 2),
			"resources/list": pages("resources", 2),
		});
		const checked = await inspect(upstream.runtime, upstream.source);
		expect(checked.tools).toEqual(["tools1", "tools2"]);
		expect(checked.resources).toHaveLength(2);
		const twice = await invoke(
			upstream.runtime,
			upstream.source,
			"tools/list",
			undefined,
			async (client) => [await client.listTools(), await client.listTools()],
		);
		expect(twice.map(({ tools }) => tools.length)).toEqual([2, 2]);
	});

	it("counts the pages of one list together, and names the reason in a dashboard check", async () => {
		upstreamLimits.messageBytes = limit;
		const upstream = await upstreamServer({ "tools/list": pages("tools") });
		const client = await agent(upstream.runtime, "legacy");
		const listed = await client.listTools();
		expect(listed.tools).toEqual([]);
		expect(listed._meta?.["toolstile/unavailable"]).toMatchObject({
			connections: [{ connection: "Limits", reason: "upstream_error" }],
		});
		expect(
			upstream.methods.filter((method) => method === "tools/list"),
		).toHaveLength(4);
		const error = await inspect(upstream.runtime, upstream.source).catch(
			(reason) => reason,
		);
		expect(error).toBeInstanceOf(UpstreamUnavailableError);
		expect(error.message).toContain("sent more data than Toolstile reads");
	});

	it.each([
		["text/plain", "payload"],
		["text/event-stream", "data: payload\n\n"],
	])("leaves every way to read a %s response working", async (type, body) => {
		const answer = () =>
			fetchWithoutRedirects(
				async () => new Response(body, { headers: { "content-type": type } }),
				"https://fixture/file",
			);
		const decode = (bytes: BufferSource) => new TextDecoder().decode(bytes);
		const response = await answer();
		const copy = response.clone();
		expect(response.bodyUsed).toBe(false);
		expect(decode(await response.arrayBuffer())).toBe(body);
		expect(response.bodyUsed).toBe(true);
		await expect(response.text()).rejects.toThrow();
		expect(await copy.clone().text()).toBe(body);
		expect(decode(await copy.bytes())).toBe(body);
		expect(await (await (await answer()).blob()).text()).toBe(body);
	});

	it("reads a copy of a response within the same limit and keeps the original readable", async () => {
		upstreamLimits.messageBytes = limit;
		const answer = async (body: string, headers = events) =>
			fetchWithoutRedirects(
				async () => new Response(body, { status: 400, headers }),
				"https://fixture/token",
			);
		const refused = await answer('{"error":"slow_down"}', json);
		const copy = refused.clone();
		expect(copy.status).toBe(400);
		expect(await copy.json()).toEqual({ error: "slow_down" });
		expect(await refused.json()).toEqual({ error: "slow_down" });

		const large = await answer(": x\n\n".repeat(limit / 4));
		await expect(large.clone().text()).rejects.toThrow(tooLarge);
		await expect(large.text()).rejects.toThrow(tooLarge);
	});

	it("bounds sign-in metadata and token responses whatever type they claim", async () => {
		upstreamLimits.messageBytes = limit;
		const closed: string[] = [];
		const url = await listen((request, response) => {
			const path = request.url ?? "";
			const issuer = `http://${request.headers.host}`;
			if (path === "/.well-known/oauth-authorization-server") {
				response.writeHead(200, json).end(
					JSON.stringify({
						issuer,
						authorization_endpoint: `${issuer}/authorize`,
						token_endpoint: `${issuer}/token`,
						response_types_supported: ["code"],
						code_challenge_methods_supported: ["S256"],
					}),
				);
				return;
			}
			if (path !== "/token" && path !== "/metadata") {
				response.writeHead(404).end();
				return;
			}
			response.on("close", () => closed.push(path));
			response.writeHead(200, events);
			// Short messages: only the total can end this.
			void (async () => {
				while (!response.destroyed) {
					response.write(`: ${"x".repeat(kib)}\n\n`.repeat(8));
					await pause(1);
				}
			})();
		});
		const send: typeof fetch = (input, init) =>
			fetchWithoutRedirects(policy().fetch, input, init);
		const metadata = await send(`${url}/metadata`);
		await expect(metadata.json()).rejects.toThrow(tooLarge);
		const provider = new UpstreamOAuthProvider({
			callbackUrl: "https://gateway/callback",
			state: "state",
			data: {
				version: 1,
				client: { client_id: "client", issuer: url },
				verifier: "v".repeat(43),
				discovery: { authorizationServerUrl: url },
			},
			save: async () => {},
			redirect: async () => {},
		});
		await expect(
			authorizeUpstream(provider, {
				serverUrl: `${url}/mcp`,
				authorizationCode: "code",
				fetchFn: send,
			}),
		).rejects.toThrow(tooLarge);
		await vi.waitFor(() => expect(closed).toEqual(["/metadata", "/token"]));
	});

	it("stops a local command whose message is too large", async () => {
		upstreamLimits.messageBytes = limit;
		const source: Upstream = {
			id: "local",
			label: "Local",
			url: "",
			transport: "stdio",
			headers: {},
			command: {
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL("./fixtures/stdio-server.mjs", import.meta.url),
					),
				],
				env: {},
			},
			rules: [{ ...emptyRules(), full: true }],
		};
		const runtime: Runtime = {
			connections: async () => [source],
			admit: async () => {},
			record: async () => {},
			validateDestination: async () => {},
			validateCommand: async (_upstream, start) => {
				await start?.check();
				start?.spawn();
			},
		};
		const call = (bytes: number) =>
			invoke(runtime, source, "tools/call", "large", (client) =>
				client.callTool({ name: "large", arguments: { bytes } }),
			);
		expect((await call(kib)).content).toEqual(text(kib).content);
		await expect(call(limit)).rejects.toThrow(tooLarge);
		// Enough for the handshake, not for the list.
		upstreamLimits.messageBytes = 300;
		await expect(inspect(runtime, source)).rejects.toThrow(
			"Local sent more data than Toolstile reads",
		);
	});
});
