import {
	Client,
	StreamableHTTPClientTransport,
	UnauthorizedError,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createDestinationPolicy,
	createMcpGateway,
	emptyRules,
	GatewayStateError,
	type Operation,
	observeTool,
	type Runtime,
	type Upstream,
	UpstreamReconnectRequired,
} from "../packages/gateway/src/index";
import { connectGatewayClient, mockMcpFetch } from "./helpers";

const docs = {
	name: "read_docs",
	inputSchema: { type: "object" as const, properties: {} },
};
const healthy = mockMcpFetch(
	(server) => {
		server.setRequestHandler("tools/list", async () => ({ tools: [docs] }));
		server.setRequestHandler("tools/call", async () => ({
			content: [{ type: "text", text: "ran" }],
		}));
		server.setRequestHandler("resources/list", async () => ({
			resources: [{ uri: "docs://one", name: "One" }],
		}));
		server.setRequestHandler("resources/templates/list", async () => ({
			resourceTemplates: [{ uriTemplate: "docs://{page}", name: "Page" }],
		}));
		server.setRequestHandler("prompts/list", async () => ({
			prompts: [{ name: "review" }],
		}));
	},
	{ capabilities: { tools: {}, resources: {}, prompts: {} } },
);
const source = (name: string, overrides: Partial<Upstream> = {}): Upstream => ({
	id: name,
	namespace: name,
	label: name.toUpperCase(),
	url: `http://${name}/mcp`,
	transport: "http",
	headers: {},
	rules: [{ ...emptyRules(), full: true }],
	...overrides,
});
const builtin = {
	definitions: [{ ...docs, name: "get_my_access" }],
	call: async () => ({ content: [] }),
};
const hostOf = (input: RequestInfo | URL) =>
	new URL(input instanceof Request ? input.url : String(input)).host;
/** The connection called "broken" answers with `failure`; every other one works. */
function setup(
	failure: typeof fetch,
	overrides: Partial<Runtime> = {},
	upstreams = [source("broken"), source("good")],
) {
	const rows = new Map<string, { operation: Operation; outcome: string }>();
	const runtime: Runtime = {
		connections: async () => upstreams,
		admit: async () => {},
		// Like the application's table: one row per operation id.
		record: async (operation, outcome) =>
			void rows.set(operation.id, { operation, outcome }),
		validateDestination: async () => {},
		fetch: (input, init) =>
			(hostOf(input) === "broken" ? failure : healthy)(input, init),
		tools: builtin,
		...overrides,
	};
	const failures = () =>
		[...rows.values()]
			.filter((row) => row.outcome !== "forwarded")
			.map((row) => [
				row.operation.connectionId,
				row.operation.method,
				row.outcome,
			]);
	return { runtime, failures };
}
const down: typeof fetch = async () =>
	new Response("db at 10.0.0.7 is down, token=hunter2", { status: 503 });
const rpcError: typeof fetch = async (input, init) => {
	const body = JSON.parse(String(init?.body ?? "{}"));
	return body.method === "tools/list"
		? Response.json({
				jsonrpc: "2.0",
				id: body.id,
				error: { code: -32000, message: "token=hunter2" },
			})
		: healthy(input, init);
};
const privateOnly = createDestinationPolicy({
	allowPrivateNetworks: false,
	resolve: async (host) => [
		{ address: host === "broken" ? "10.0.0.7" : "1.1.1.1", family: 4 },
	],
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a list with a failing connection", () => {
	it("keeps the built-in tools and working connections for every kind of list", async () => {
		const { runtime, failures } = setup(down);
		const client = await connectGatewayClient(runtime);
		try {
			const tools = await client.listTools();
			expect(tools.tools.map(({ name }) => name)).toEqual([
				"get_my_access",
				"good__read_docs",
			]);
			const resources = await client.listResources();
			expect(resources.resources).toHaveLength(1);
			const templates = await client.listResourceTemplates();
			expect(templates.resourceTemplates).toHaveLength(1);
			const prompts = await client.listPrompts();
			expect(prompts.prompts.map(({ name }) => name)).toEqual(["good__review"]);
			for (const result of [tools, resources, templates, prompts]) {
				expect(result._meta?.["toolstile/unavailable"]).toEqual({
					message: expect.stringContaining("Nothing was removed"),
					connections: [{ connection: "BROKEN", reason: "upstream_error" }],
				});
				expect(JSON.stringify(result)).not.toMatch(/hunter2|10\.0\.0\.7/);
			}
			// One row for each list, so none is reported twice.
			expect(failures()).toEqual(
				Array(4).fill(["broken", "initialize", "upstream_error"]),
			);
		} finally {
			await client.close();
		}
	});
	it("says nothing about unavailable connections when all of them work", async () => {
		const { runtime, failures } = setup(healthy);
		const client = await connectGatewayClient(runtime);
		try {
			const result = await client.listTools();
			expect(result.tools).toHaveLength(3);
			expect(result._meta?.["toolstile/unavailable"]).toBeUndefined();
			expect(failures()).toEqual([]);
		} finally {
			await client.close();
		}
	});
	it.each([
		[
			"a refused address",
			{
				validateDestination: async (url: URL) => {
					if (url.host === "broken")
						await privateOnly.validateDestination(
							new URL("https://broken/mcp"),
						);
				},
			},
			healthy,
			{},
			["broken", "initialize", "address_refused"],
		],
		[
			"an ended sign-in",
			{},
			healthy,
			{
				authProvider: {
					token: async () => {
						throw new UpstreamReconnectRequired();
					},
				},
			},
			["broken", "initialize", "sign_in_failed"],
		],
		[
			"a refused token",
			{},
			async () => new Response(null, { status: 401 }),
			{},
			["broken", "initialize", "sign_in_failed"],
		],
		[
			"a JSON-RPC error in a successful response",
			{},
			rpcError,
			{},
			["broken", "tools/list", "upstream_error"],
		],
	] as [string, Partial<Runtime>, typeof fetch, Partial<Upstream>, string[]][])(
		"records %s once, with its reason",
		async (_name, overrides, failure, connection, row) => {
			const { runtime, failures } = setup(failure, overrides, [
				source("broken", connection),
				source("good"),
			]);
			const client = await connectGatewayClient(runtime);
			try {
				const result = await client.listTools();
				expect(result.tools.map(({ name }) => name)).toContain(
					"good__read_docs",
				);
				expect(result._meta?.["toolstile/unavailable"]).toMatchObject({
					connections: [{ connection: "BROKEN", reason: row[2] }],
				});
				expect(failures()).toEqual([row]);
			} finally {
				await client.close();
			}
		},
	);
	it("still calls a working connection and returns the failing one's own error", async () => {
		const { runtime, failures } = setup(healthy, {
			validateDestination: async (url) => {
				if (url.host === "broken")
					await privateOnly.validateDestination(new URL("https://broken/mcp"));
			},
		});
		const client = await connectGatewayClient(runtime);
		try {
			expect(
				(await client.callTool({ name: "good__read_docs", arguments: {} }))
					.content,
			).toEqual([{ type: "text", text: "ran" }]);
			await expect(
				client.callTool({ name: "broken__read_docs", arguments: {} }),
			).rejects.toThrow("not permitted by network settings");
			expect(failures()).toEqual([["broken", "initialize", "address_refused"]]);
		} finally {
			await client.close();
		}
	});
	it("neither lists nor records tools of a connection that fails partway, and keeps blocks and reviews", async () => {
		const observed: string[] = [];
		const review = (reviewed: [string, string][]) => ({
			reviewed: new Map(reviewed),
			observe: async (tools: { name: string }[]) =>
				void observed.push(...tools.map(({ name }) => name)),
		});
		let pages = 0;
		const secondPageFails: typeof fetch = async (input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}"));
			if (body.method !== "tools/list") return healthy(input, init);
			return ++pages === 1
				? Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { tools: [docs], nextCursor: "2" },
					})
				: new Response("down", { status: 500 });
		};
		const blocked = { ...emptyRules(), full: true };
		blocked.block = { ...blocked.block, tools: ["read_docs"] };
		const { runtime } = setup(secondPageFails, {}, [
			source("broken", { toolReview: review([]) }),
			source("blocked", { rules: [blocked] }),
			source("held", { toolReview: review([["read_docs", "0".repeat(64)]]) }),
			source("good", {
				toolReview: review([["read_docs", observeTool(docs).digest]]),
			}),
			source("ungranted", { rules: [emptyRules()] }),
		]);
		const client = await connectGatewayClient(runtime);
		try {
			const result = await client.listTools();
			expect(result.tools.map(({ name }) => name)).toEqual([
				"get_my_access",
				"good__read_docs",
			]);
			// Only the connection that answered in full has a tool waiting for review.
			expect(observed).toEqual(["read_docs"]);
			expect(result._meta?.["toolstile/unavailable"]).toMatchObject({
				connections: [{ connection: "BROKEN" }],
			});
		} finally {
			await client.close();
		}
	});
	it("tells a client that cached lists nothing it may reuse", async () => {
		const { runtime } = setup(down, { sessionKey: "owner:agent" });
		const gateway = createMcpGateway();
		const client = new Client(
			{ name: "modern", version: "1" },
			{ versionNegotiation: { mode: "auto" } },
		);
		await client.connect(
			new StreamableHTTPClientTransport(new URL("http://gateway/mcp"), {
				fetch: (input, init) =>
					gateway.handle(new Request(input, init), runtime),
			}),
		);
		try {
			expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
			const result = await client.listTools();
			expect(result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
			expect(result._meta?.["toolstile/unavailable"]).toBeDefined();
		} finally {
			await client.close();
			await gateway.close();
		}
	});
});

describe("a failure of the request itself", () => {
	const failsWith = async (
		overrides: Partial<Runtime>,
		message: string,
		failure: typeof fetch = down,
		upstreams?: Upstream[],
	) => {
		const { runtime } = setup(failure, overrides, upstreams);
		const client = await connectGatewayClient(runtime);
		try {
			await expect(client.listTools()).rejects.toThrow(message);
		} finally {
			await client.close();
		}
	};
	// The database can be refused with the very code an unreachable upstream has.
	const database = () =>
		Object.assign(new Error("database unavailable"), { code: "ECONNREFUSED" });
	it("fails the list when access or the database fails, even beside a failing connection", async () => {
		for (const hook of ["check", "admit"] as const)
			await failsWith(
				{
					[hook]: async () => {
						throw database();
					},
				},
				"database unavailable",
				healthy,
			);
		await failsWith(
			{
				record: async () => {
					throw database();
				},
			},
			"database unavailable",
			rpcError,
		);
		let reads = 0;
		await failsWith(
			{
				connection: async (id) => {
					if (++reads > 1) throw database();
					return source(id);
				},
			},
			"database unavailable",
			healthy,
		);
	});
	it("fails the list when the network settings or a stored sign-in cannot be read", async () => {
		const policy = createDestinationPolicy({
			allowPrivateNetworks: async () => {
				throw database();
			},
		});
		await failsWith(
			{ validateDestination: policy.validateDestination },
			"Toolstile could not read its own data",
			healthy,
		);
		await failsWith(
			{ fetch: policy.fetch },
			"Toolstile could not read its own data",
		);
	});
	it("fails the list when the agent is revoked or its access changes while a connection fails", async () => {
		let revoked = false;
		const failing: typeof fetch = async (input, init) => {
			revoked = true;
			return down(input, init);
		};
		await failsWith(
			{
				authenticate: async () => {
					if (revoked) throw new Error("agent revoked");
				},
			},
			"agent revoked",
			failing,
			[source("broken")],
		);
		revoked = false;
		await failsWith(
			{
				connection: async (id) =>
					source(id, revoked ? { rules: [emptyRules()] } : {}),
			},
			"authorization changed",
			failing,
			[source("broken")],
		);
	});
});

describe("a connection over HTTP+SSE", () => {
	it.each([
		[new UpstreamReconnectRequired(), "sign_in_failed"],
		[new Error("provider is down"), "upstream_error"],
	])("keeps the reason its sign-in failed: %s", async (error, reason) => {
		const { runtime, failures } = setup(healthy, {}, [
			source("broken", {
				transport: "sse",
				authProvider: {
					token: async () => {
						throw error;
					},
				},
			}),
			source("good"),
		]);
		const client = await connectGatewayClient(runtime);
		try {
			const result = await client.listTools();
			expect(result.tools).toHaveLength(2);
			expect(result._meta?.["toolstile/unavailable"]).toMatchObject({
				connections: [{ reason }],
			});
			expect(failures().map(([, , outcome]) => outcome)).toEqual([reason]);
		} finally {
			await client.close();
		}
	});
	it("fails the list when its stored sign-in or the network settings cannot be read", async () => {
		const unreadable = async () => {
			throw new GatewayStateError(new Error("db"));
		};
		for (const [connection, failure] of [
			[{ authProvider: { token: unreadable } }, healthy],
			[{}, unreadable],
		] as [Partial<Upstream>, typeof fetch][]) {
			const { runtime } = setup(failure, {}, [
				source("broken", { transport: "sse", ...connection }),
				source("good"),
			]);
			const client = await connectGatewayClient(runtime);
			try {
				await expect(client.listTools()).rejects.toThrow(
					"Toolstile could not read its own data",
				);
			} finally {
				await client.close();
			}
		}
	});
});

describe("a local command", () => {
	const command = (args: string[], program = process.execPath) =>
		source("broken", {
			url: "",
			transport: "stdio",
			command: { command: program, args, env: {} },
		});
	const allow: NonNullable<Runtime["validateCommand"]> = async (_u, start) => {
		await start?.check();
		start?.spawn();
	};
	it.each([
		["is missing", command([], "/nonexistent/toolstile-test-command")],
		["exits before answering", command(["-e", "process.exit(3)"])],
	])("that %s is left out, with one row", async (_name, connection) => {
		const { runtime, failures } = setup(healthy, { validateCommand: allow }, [
			connection,
			source("good"),
		]);
		const client = await connectGatewayClient(runtime);
		try {
			const result = await client.listTools();
			expect(result.tools).toHaveLength(2);
			expect(result._meta?.["toolstile/unavailable"]).toMatchObject({
				connections: [{ connection: "BROKEN", reason: "upstream_error" }],
			});
			expect(failures()).toEqual([["broken", "initialize", "upstream_error"]]);
		} finally {
			await client.close();
		}
	});
	it("the host no longer allows fails the list, before or at its start", async () => {
		for (const atStart of [false, true]) {
			const { runtime } = setup(
				healthy,
				{
					validateCommand: async (_u, start) => {
						if (!!start === atStart) throw new Error("not an operator");
					},
				},
				[command(["-e", ""]), source("good")],
			);
			const client = await connectGatewayClient(runtime);
			try {
				await expect(client.listTools()).rejects.toThrow("not an operator");
			} finally {
				await client.close();
			}
		}
	});
});

describe("a connection that never answers", () => {
	const hang: typeof fetch = (_input, init) =>
		new Promise((_resolve, reject) => {
			const signal = init?.signal;
			signal?.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			});
		});
	const silentStream: typeof fetch = async () =>
		new Response(new ReadableStream(), {
			headers: { "content-type": "text/event-stream" },
		});
	/** Shortens the list's limits; every other timeout keeps its length. */
	const shorten = () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const limits: number[] = [];
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			limits.push(ms);
			return timeout(50);
		});
		return limits;
	};
	it.each([
		["the first request", hang, {}],
		[
			"the list itself",
			(async (input, init) =>
				JSON.parse(String(init?.body ?? "{}")).method === "tools/list"
					? hang(input, init)
					: healthy(input, init)) as typeof fetch,
			{},
		],
		[
			"its sign-in",
			healthy,
			{ authProvider: { token: () => new Promise<string>(() => {}) } },
		],
		["an SSE stream that does not open", hang, { transport: "sse" }],
		["an SSE stream without its endpoint", silentStream, { transport: "sse" }],
		[
			"an SSE sign-in",
			healthy,
			{
				transport: "sse",
				authProvider: { token: () => new Promise<string>(() => {}) },
			},
		],
	])(
		"is left out once its time is up: %s",
		async (_name, failure, connection) => {
			const limits = shorten();
			const { runtime, failures } = setup(failure, {}, [
				source("broken", connection),
				source("good"),
			]);
			const client = await connectGatewayClient(runtime);
			try {
				const started = Date.now();
				const result = await client.listTools();
				expect(Date.now() - started).toBeLessThan(5_000);
				expect(result.tools.map(({ name }) => name)).toEqual([
					"get_my_access",
					"good__read_docs",
				]);
				expect(failures()).toHaveLength(1);
				expect(failures()[0][2]).toBe("upstream_error");
				// Below the 60 seconds after which MCP clients usually give up on the list.
				for (const limit of limits) expect(limit).toBeLessThanOrEqual(45_000);
			} finally {
				await client.close();
			}
		},
	);
	it("does not reopen an SSE stream whose sign-in finishes after its time is up", async () => {
		shorten();
		let streams = 0,
			refreshed!: () => void;
		const refresh = new Promise<void>((resolve) => {
			refreshed = resolve;
		});
		const { runtime } = setup(
			async () => {
				streams++;
				return new Response(null, { status: 401 });
			},
			{},
			[
				source("broken", {
					transport: "sse",
					authProvider: {
						token: async () => "token",
						onUnauthorized: () => refresh,
					},
				}),
				source("good"),
			],
		);
		const client = await connectGatewayClient(runtime);
		try {
			expect((await client.listTools()).tools).toHaveLength(2);
			refreshed();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(streams).toBe(1);
		} finally {
			await client.close();
		}
	});
	it("closes a silent SSE stream when the agent cancels its call", async () => {
		let stream: AbortSignal | null | undefined;
		const { runtime } = setup(
			async (input, init) => {
				stream = init?.signal;
				return silentStream(input, init);
			},
			{ sessionKey: "owner:agent" },
			[source("broken", { transport: "sse" })],
		);
		const gateway = createMcpGateway();
		const client = new Client({ name: "cancels", version: "1" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL("http://gateway/mcp"), {
				fetch: (input, init) =>
					gateway.handle(new Request(input, init), runtime),
			}),
		);
		const cancel = new AbortController();
		try {
			const call = client.callTool(
				{ name: "broken__read_docs", arguments: {} },
				{ signal: cancel.signal },
			);
			await vi.waitFor(() => expect(stream).toBeDefined());
			cancel.abort(new Error("cancelled"));
			await expect(call).rejects.toThrow("cancelled");
			await vi.waitFor(() => expect(stream?.aborted).toBe(true));
		} finally {
			await client.close();
			await gateway.close();
		}
	});
	it("records one row when the database is slower than the timeout, and fails the list when that write fails", async () => {
		shorten();
		const listHangs: typeof fetch = async (input, init) =>
			JSON.parse(String(init?.body ?? "{}")).method === "tools/list"
				? hang(input, init)
				: healthy(input, init);
		for (const broken of [false, true]) {
			const { runtime, failures } = setup(listHangs, {}, [source("broken")]);
			const record = runtime.record;
			runtime.record = async (...row) => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				if (broken) throw new Error("database unavailable");
				await record(...row);
			};
			const client = await connectGatewayClient(runtime);
			try {
				if (broken) await expect(client.listTools()).rejects.toThrow();
				else {
					expect((await client.listTools()).tools).toHaveLength(1);
					await new Promise((resolve) => setTimeout(resolve, 60));
					expect(failures()).toEqual([
						["broken", "tools/list", "upstream_error"],
					]);
				}
			} finally {
				await client.close();
			}
		}
	});
	it("reads at most six at once and still reaches the connections behind them", async () => {
		shorten();
		let running = 0,
			peak = 0;
		const counted: typeof fetch = async (input, init) => {
			peak = Math.max(peak, ++running);
			try {
				return await hang(input, init);
			} finally {
				running--;
			}
		};
		const { runtime } = setup(counted, {}, [
			...Array.from({ length: 8 }, (_, index) =>
				source(`b${index}`, { url: "http://broken/mcp" }),
			),
			source("good"),
		]);
		const client = await connectGatewayClient(runtime);
		try {
			const result = await client.listTools();
			expect(result.tools.map(({ name }) => name)).toContain("good__read_docs");
			expect(peak).toBe(6);
		} finally {
			await client.close();
		}
	});
	it("stops when the agent cancels its request, without trying the rest", async () => {
		const opened: string[] = [];
		const upstreams = Array.from({ length: 12 }, (_, index) =>
			source(`b${index}`, { url: "http://broken/mcp" }),
		);
		const cancel = new AbortController();
		let arrived!: () => void;
		const started = new Promise<void>((resolve) => {
			arrived = resolve;
		});
		const { runtime } = setup(
			(input, init) => {
				arrived();
				return hang(input, init);
			},
			{
				check: async (id) => void opened.push(id),
				sessionKey: "owner:agent",
			},
			upstreams,
		);
		const gateway = createMcpGateway();
		const client = new Client({ name: "cancels", version: "1" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL("http://gateway/mcp"), {
				fetch: (input, init) =>
					gateway.handle(new Request(input, init), runtime),
			}),
		);
		try {
			const listing = client.listTools({}, { signal: cancel.signal });
			await started;
			cancel.abort(new Error("cancelled"));
			await expect(listing).rejects.toThrow("cancelled");
			await vi.waitFor(() => expect(gateway.size).toBe(1));
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(new Set(opened).size).toBe(6);
		} finally {
			await client.close();
			await gateway.close();
		}
	});
});

it("keeps UnauthorizedError recognisable as a failed sign-in", async () => {
	const { runtime } = setup(healthy, {}, [
		source("broken", {
			authProvider: {
				token: async () => "stale",
				onUnauthorized: async () => {
					throw new UnauthorizedError();
				},
			},
		}),
	]);
	runtime.fetch = async () => new Response(null, { status: 401 });
	const client = await connectGatewayClient(runtime);
	try {
		expect(
			(await client.listTools())._meta?.["toolstile/unavailable"],
		).toMatchObject({ connections: [{ reason: "sign_in_failed" }] });
	} finally {
		await client.close();
	}
});
