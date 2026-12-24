import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
	createMcpHandler,
	createRequestStateCodec,
	InMemoryServerEventBus,
	inputRequired,
	type JSONRPCMessage,
	Server,
	type ServerContext,
	type ServerEvent,
	type Transport,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { createClient } from "@toolstile/api/client";
import pg from "pg";
import { expect } from "vitest";
import * as schema from "../apps/web/src/server/schema";
import { digest, issueToken } from "../packages/auth/src/index";
import { migrateDatabase, openDatabase } from "../packages/database/src/index";
import {
	emptyRules,
	handleMcp,
	type Runtime,
} from "../packages/gateway/src/index";
import {
	type UpstreamOAuthData,
	UpstreamOAuthProvider,
	UpstreamReconnectRequired,
} from "../packages/gateway/src/oauth";

export const TEST_PASSWORD = "Local-test-password-12345";

export function defined<T>(value: T | null | undefined): T {
	assert.ok(value !== null && value !== undefined, "Expected a fixture value");
	return value;
}

/** Sign-in and sign-up limits count per client address, so each fixture account gets its own. */
export const clientAddressHeader = () => ({
	"X-Forwarded-For": `10.${[...randomBytes(3)].join(".")}`,
});

export function extractCookie(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
}

export async function signUpInvited(
	pool: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
	base: string,
	opts: {
		email?: string | null;
		name?: string;
		password?: string;
		invited?: boolean;
		handleAuth?: (req: Request) => Promise<Response>;
	} = {},
) {
	const email =
		opts.email === undefined ? `${randomUUID()}@test.invalid` : opts.email;
	const token = issueToken();
	if (opts.invited !== false)
		await pool.query(
			'insert into invitations(id,email,"expiresAt") values($1,$2,$3)',
			[digest(token), email ?? null, new Date(Date.now() + 3_600_000)],
		);
	const req = new Request(`${base}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			Origin: base,
			"Content-Type": "application/json",
			...clientAddressHeader(),
		},
		body: JSON.stringify({
			name: opts.name ?? "Test user",
			email: email ?? undefined,
			password: opts.password ?? TEST_PASSWORD,
			invitationToken: token,
		}),
	});
	const response = opts.handleAuth
		? await opts.handleAuth(req)
		: await fetch(req);
	return { response, cookie: extractCookie(response), email, token };
}

export function apiClient(base: string, cookie: string) {
	return createClient(`${base}/api/rpc`, () => ({ cookie, origin: base }));
}

/** A migrated database for one test file. Like the suite's HTTP fixture, it allows private
 * networks, where the upstream fixtures listen; `privateNetworks: false` keeps the
 * instance's own default (no settings saved). `migrationsFolder` starts from an earlier
 * release's migrations. */
export async function createAccountTestDatabase({
	privateNetworks = true,
	migrationsFolder = "apps/web/postgres-migrations",
}: { privateNetworks?: boolean; migrationsFolder?: string } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "toolstile-account-"));
	let file = join(directory, "pglite");
	let admin: pg.Pool | undefined;
	const databaseName = `core_fixture_${randomUUID().replaceAll("-", "")}`;
	if (process.env.TEST_DATABASE_URL?.startsWith("postgres")) {
		admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
		await admin.query(`CREATE DATABASE "${databaseName}"`);
		const url = new URL(process.env.TEST_DATABASE_URL);
		url.pathname = `/${databaseName}`;
		file = url.href;
	}
	const storage = openDatabase(file, { schema });
	try {
		await migrateDatabase(storage.db, { migrationsFolder });
		if (privateNetworks)
			await storage.pool.query(
				`insert into instance_settings(id,"allowPrivateNetwork") values('instance',true)`,
			);
	} catch (error) {
		await storage.pool.end();
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
	return {
		url: file,
		...storage,
		async close() {
			await storage.pool.end();
			if (admin) {
				await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
				await admin.end();
			}
			await rm(directory, { recursive: true, force: true });
		},
	};
}

export function accountTestEnv(name: string) {
	const value = process.env[name];
	if (!value)
		throw new Error(`${name} is required for account integration tests`);
	return value;
}

const toRequest = (input: RequestInfo | URL, init?: RequestInit) =>
	input instanceof Request && !init ? input : new Request(input, init);

export function mockMcpFetch(
	configure?: (server: Server) => void,
	opts: { capabilities?: Record<string, unknown> } = {},
): typeof fetch {
	return async (input, init) => {
		const server = new Server(
			{ name: "fixture", version: "1" },
			{
				capabilities: (opts.capabilities ?? {
					tools: {},
					resources: {},
					prompts: {},
				}) as never,
			},
		);
		configure?.(server);
		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
			enableJsonResponse: true,
		});
		await server.connect(transport);
		try {
			return await transport.handleRequest(toRequest(input, init));
		} finally {
			await server.close();
		}
	};
}

export function gatewayRuntime(
	fetchFn: typeof fetch,
	overrides: Partial<Runtime> = {},
): Runtime {
	return {
		connections: async () => [
			{
				id: "a",
				label: "Fixture",
				url: "http://fixture/mcp",
				transport: "http",
				headers: {},
				rules: [{ ...emptyRules(), full: true }],
			},
		],
		admit: async () => {},
		record: async () => {},
		validateDestination: async () => {},
		fetch: fetchFn,
		...overrides,
	};
}

export async function connectGatewayClient(
	runtime: Runtime,
	clientOpts?: ConstructorParameters<typeof Client>[1],
) {
	const client = new Client({ name: "test-agent", version: "1" }, clientOpts);
	await client.connect(
		new StreamableHTTPClientTransport(new URL("http://gateway/mcp"), {
			fetch: (i, init) => handleMcp(toRequest(i, init), runtime),
		}),
	);
	return client;
}

export async function serveFixture(request: typeof fetch, port = 0) {
	const server = createServer(async (incoming, outgoing) => {
		const abort = new AbortController();
		outgoing.once("close", () => abort.abort());
		try {
			const chunks: Buffer[] = [];
			for await (const c of incoming) chunks.push(Buffer.from(c));
			const headers = new Headers();
			for (const [k, v] of Object.entries(incoming.headers))
				if (v) headers.set(k, Array.isArray(v) ? v.join(",") : v);
			const res = await request(
				new Request(`http://127.0.0.1${incoming.url}`, {
					method: incoming.method,
					headers,
					signal: abort.signal,
					...(incoming.method !== "GET" && incoming.method !== "HEAD"
						? { body: Buffer.concat(chunks) }
						: {}),
				}),
			);
			outgoing.writeHead(res.status, Object.fromEntries(res.headers));
			outgoing.flushHeaders();
			if (!res.body) return void outgoing.end();
			Readable.from(
				(async function* () {
					const reader = defined(res.body).getReader();
					const cancel = () => void reader.cancel().catch(() => {});
					abort.signal.addEventListener("abort", cancel, { once: true });
					if (abort.signal.aborted) cancel();
					try {
						for (;;) {
							const { value, done } = await reader.read();
							if (done) return;
							yield Buffer.from(value);
						}
					} finally {
						abort.signal.removeEventListener("abort", cancel);
						await reader.cancel().catch(() => {});
						reader.releaseLock();
					}
				})(),
			)
				.on("error", () => outgoing.destroy())
				.pipe(outgoing);
		} catch {
			if (!outgoing.headersSent) outgoing.writeHead(500);
			outgoing.end();
		}
	});
	await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
	const addr = server.address();
	if (!addr || typeof addr === "string")
		throw new Error("Fixture failed to listen");
	return {
		url: `http://127.0.0.1:${addr.port}/mcp`,
		port: addr.port,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((r) => server.close(() => r()));
		},
	};
}

export async function startFixture(port = 0) {
	let calls = 0;
	const mcpFetch = mockMcpFetch(
		(s) => {
			s.setRequestHandler("tools/list", async () => ({
				tools: ["read_docs", "write_note", "delete_note"].map((name) => ({
					name,
					description: `Local fixture: ${name}`,
					inputSchema: {
						type: "object",
						properties: { text: { type: "string" } },
					},
				})),
			}));
			s.setRequestHandler("tools/call", async (req) => {
				calls++;
				return {
					content: [
						{ type: "text", text: `${req.params.name}: local fixture success` },
					],
				};
			});
			s.setRequestHandler("resources/list", async () => ({
				resources: [{ uri: "test://readme", name: "Fixture readme" }],
			}));
			s.setRequestHandler("resources/read", async () => ({
				contents: [{ uri: "test://readme", text: "Local fixture document" }],
			}));
			s.setRequestHandler("prompts/list", async () => ({
				prompts: [{ name: "review", description: "A local fixture prompt" }],
			}));
			s.setRequestHandler("prompts/get", async () => ({
				messages: [
					{
						role: "user",
						content: {
							type: "text",
							text: "Review the local fixture document",
						},
					},
				],
			}));
			s.setRequestHandler("completion/complete", async () => ({
				completion: { values: ["fixture completion"] },
			}));
		},
		{
			capabilities: { tools: {}, resources: {}, prompts: {}, completions: {} },
		},
	);
	const http = await serveFixture(async (i, init) => {
		const req = toRequest(i, init);
		return req.method === "GET"
			? new Response(null, { status: 405, headers: { Allow: "POST" } })
			: mcpFetch(req);
	}, port);
	return { url: http.url, calls: () => calls, close: http.close };
}

export function modernFixture() {
	const calls: { method: string; id: string | number | undefined }[] = [],
		seen: unknown[] = [];
	let starts = 0;
	const codec = createRequestStateCodec<{ step: string; roots?: unknown }>({
		key: randomBytes(32),
	});
	const handler = createMcpHandler(
		() => {
			const s = new Server(
				{ name: "modern-only", version: "1" },
				{
					capabilities: { tools: {}, prompts: {}, resources: {} },
					requestState: { verify: codec.verify },
				},
			);
			async function interact(ctx: ServerContext) {
				const state = ctx.mcpReq.requestState<{
					step: string;
					roots?: unknown;
				}>();
				if (!state) {
					starts++;
					return inputRequired({
						inputRequests: { roots: inputRequired.listRoots() },
						requestState: await codec.mint({ step: "roots" }),
					});
				}
				if (state.step === "roots") {
					const roots = ctx.mcpReq.inputResponses?.roots;
					seen.push(roots);
					return inputRequired({
						inputRequests: {
							sample: inputRequired.createMessage({
								messages: [
									{
										role: "user",
										content: { type: "text", text: "Summarize" },
									},
								],
								maxTokens: 20,
							}),
							confirmation: inputRequired.elicit({
								message: "Continue?",
								requestedSchema: {
									type: "object",
									properties: { confirm: { type: "boolean" } },
								},
							}),
						},
						requestState: await codec.mint({ step: "details", roots }),
					});
				}
				const pt = ctx.mcpReq._meta?.progressToken;
				if (typeof pt === "number" || typeof pt === "string")
					await ctx.mcpReq.notify({
						method: "notifications/progress",
						params: { progressToken: pt, progress: 1, total: 1 },
					});
				return { roots: state.roots, ...ctx.mcpReq.inputResponses };
			}
			s.setRequestHandler("tools/list", async () => ({
				tools: [{ name: "interactive", inputSchema: { type: "object" } }],
			}));
			s.setRequestHandler("prompts/list", async () => ({
				prompts: [{ name: "interactive" }],
			}));
			s.setRequestHandler("resources/list", async () => ({
				resources: [{ uri: "docs://one", name: "One" }],
			}));
			s.setRequestHandler("tools/call", async (_r, c) => {
				const r = await interact(c);
				return "resultType" in r
					? r
					: { content: [{ type: "text", text: JSON.stringify(r) }] };
			});
			s.setRequestHandler("prompts/get", async (_r, c) => {
				const r = await interact(c);
				return "resultType" in r
					? r
					: {
							messages: [
								{
									role: "user",
									content: { type: "text", text: JSON.stringify(r) },
								},
							],
						};
			});
			s.setRequestHandler("resources/read", async (_r, c) => {
				const r = await interact(c);
				return "resultType" in r
					? r
					: { contents: [{ uri: "docs://one", text: JSON.stringify(r) }] };
			});
			return s;
		},
		{ legacy: "reject", responseMode: "auto" },
	);
	const request: typeof fetch = async (i, init) => {
		const req = toRequest(i, init),
			body = await req
				.clone()
				.json()
				.catch(() => ({}));
		calls.push({ method: body.method, id: body.id });
		return handler.fetch(req);
	};
	return { request, calls, seen, starts: () => starts };
}

export function oauthFixture(
	callbackUrl = "https://gateway.example/oauth/upstream/callback",
) {
	const server = "https://mcp.example/mcp",
		issuer = "https://accounts.example";
	let saved: UpstreamOAuthData = { version: 1 },
		redirect: URL | undefined,
		tokenRequests = 0;
	const provider = (interactive = true) =>
		new UpstreamOAuthProvider({
			callbackUrl,
			state: "fixture-state",
			data: saved,
			save: async (d) => {
				saved = d;
			},
			redirect: async (u) => {
				if (!interactive) throw new UpstreamReconnectRequired();
				redirect = u;
			},
		});
	const request: typeof fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (
			url.origin === "https://mcp.example" &&
			url.pathname.includes(".well-known/oauth-protected-resource")
		)
			return Response.json({
				resource: server,
				authorization_servers: [issuer],
				scopes_supported: ["mcp:access"],
			});
		if (url.href === `${issuer}/.well-known/oauth-authorization-server`)
			return Response.json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				registration_endpoint: `${issuer}/register`,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
				authorization_response_iss_parameter_supported: true,
			});
		if (url.href === `${issuer}/register`)
			return Response.json(
				{
					client_id: "fixture-client",
					redirect_uris: [callbackUrl],
					token_endpoint_auth_method: "none",
				},
				{ status: 201 },
			);
		if (url.href === `${issuer}/token`) {
			tokenRequests++;
			const body = new URLSearchParams(String(init?.body));
			expect(body.get("client_id")).toBe("fixture-client");
			if (body.get("grant_type") === "authorization_code") {
				expect(body.get("redirect_uri")).toBe(callbackUrl);
				expect(
					createHash("sha256")
						.update(defined(body.get("code_verifier")))
						.digest("base64url"),
				).toBe(redirect?.searchParams.get("code_challenge"));
			} else expect(body.get("refresh_token")).toBe("fixture-refresh");
			return Response.json({
				access_token: `fixture-access-${tokenRequests}`,
				token_type: "Bearer",
				expires_in: 3600,
				...(body.get("grant_type") === "authorization_code"
					? { refresh_token: "fixture-refresh" }
					: {}),
			});
		}
		return new Response("Not found", { status: 404 });
	};
	return {
		server,
		issuer,
		request,
		provider,
		saved: () => saved,
		redirect: () => redirect,
		setRedirect: (v: string) => {
			redirect = new URL(v);
		},
		tokenRequests: () => tokenRequests,
		expire: () => {
			saved.expiresAt = Date.now() - 1;
		},
	};
}

export async function startOAuthHttpFixture(port = 0) {
	const mcp = await startFixture(),
		codes = new Map<
			string,
			{ challenge: string; redirect: string; clientId: string }
		>();
	let origin = "",
		access = "",
		refresh = "",
		exchanges = 0;
	const http = await serveFixture(async (i, init) => {
		const req = toRequest(i, init),
			url = new URL(req.url);
		if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
			return Response.json({
				resource: `${origin}/mcp`,
				authorization_servers: [origin],
			});
		if (url.pathname === "/.well-known/oauth-authorization-server")
			return Response.json({
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				registration_endpoint: `${origin}/register`,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				token_endpoint_auth_methods_supported: ["none"],
				code_challenge_methods_supported: ["S256"],
				authorization_response_iss_parameter_supported: true,
			});
		if (url.pathname === "/register")
			return Response.json(
				{
					...(await req.json()),
					client_id: "local-oauth-fixture",
					token_endpoint_auth_method: "none",
				},
				{ status: 201 },
			);
		if (url.pathname === "/authorize") {
			const code = randomUUID(),
				q = url.searchParams;
			if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge"))
				return Response.json({ error: "invalid_request" }, { status: 400 });
			const redir = defined(q.get("redirect_uri"));
			codes.set(code, {
				challenge: defined(q.get("code_challenge")),
				redirect: redir,
				clientId: defined(q.get("client_id")),
			});
			const cb = new URL(redir);
			cb.searchParams.set("code", code);
			cb.searchParams.set("state", defined(q.get("state")));
			cb.searchParams.set("iss", origin);
			return new Response(null, {
				status: 302,
				headers: { Location: cb.href },
			});
		}
		if (url.pathname === "/token") {
			const form = new URLSearchParams(await req.text());
			if (form.get("grant_type") === "authorization_code") {
				const code = defined(form.get("code")),
					saved = codes.get(code);
				codes.delete(code);
				if (
					!saved ||
					createHash("sha256")
						.update(form.get("code_verifier") ?? "")
						.digest("base64url") !== saved.challenge ||
					form.get("redirect_uri") !== saved.redirect ||
					form.get("client_id") !== saved.clientId
				)
					return Response.json({ error: "invalid_grant" }, { status: 400 });
			} else if (
				form.get("grant_type") !== "refresh_token" ||
				form.get("refresh_token") !== refresh
			)
				return Response.json({ error: "invalid_grant" }, { status: 400 });
			exchanges++;
			access = randomUUID();
			refresh = randomUUID();
			return Response.json({
				access_token: access,
				refresh_token: refresh,
				token_type: "Bearer",
				expires_in: 3600,
			});
		}
		if (url.pathname === "/mcp") {
			if (!access || req.headers.get("authorization") !== `Bearer ${access}`)
				return new Response(null, {
					status: 401,
					headers: {
						"WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
					},
				});
			const headers = new Headers(req.headers);
			for (const h of [
				"host",
				"authorization",
				"content-length",
				"transfer-encoding",
				"connection",
			])
				headers.delete(h);
			return fetch(mcp.url, {
				method: req.method,
				headers,
				...(req.method !== "GET" && req.method !== "HEAD"
					? { body: await req.arrayBuffer() }
					: {}),
			});
		}
		return Response.json({ error: "not_found" }, { status: 404 });
	}, port);
	origin = `http://127.0.0.1:${http.port}`;
	return {
		url: `${origin}/mcp`,
		exchanges: () => exchanges,
		close: async () => {
			await http.close();
			await mcp.close();
		},
	};
}

export function sessionFixture() {
	const requests: { method: string; accept: string | null }[] = [],
		seen: string[] = [],
		callbacks: string[] = [];
	const upstreams: {
		server: Server;
		transport: WebStandardStreamableHTTPServerTransport;
		subscribed: Set<string>;
	}[] = [];
	let aborted = 0;
	const request: typeof fetch = async (i, init) => {
		const req = toRequest(i, init);
		requests.push({ method: req.method, accept: req.headers.get("accept") });
		const id = req.headers.get("mcp-session-id");
		if (req.method === "GET")
			req.signal.addEventListener("abort", () => {
				aborted++;
			});
		let upstream = upstreams.find((e) => e.transport.sessionId === id);
		if (!id) {
			const s = new Server(
				{ name: "interactive-fixture", version: "1" },
				{
					capabilities: {
						tools: {},
						resources: { subscribe: true, listChanged: true },
					},
				},
			);
			const subscribed = new Set<string>();
			s.setRequestHandler("tools/list", async () => ({
				tools: [
					{ name: "interactive", inputSchema: { type: "object" } },
					{ name: "roots_only", inputSchema: { type: "object" } },
				],
			}));
			s.setRequestHandler("tools/call", async (r, ctx) => {
				const opts = { relatedRequestId: ctx.mcpReq.id };
				const roots = await s.listRoots({}, opts);
				seen.push(roots.roots[0]?.uri ?? "none");
				if (r.params.name === "roots_only")
					return { content: [{ type: "text", text: "roots returned" }] };
				const sample = await s.createMessage(
					{
						messages: [
							{ role: "user", content: { type: "text", text: "Summarize" } },
						],
						maxTokens: 20,
					},
					opts,
				);
				const answer = await s.elicitInput(
					{
						message: "Continue?",
						requestedSchema: {
							type: "object",
							properties: { name: { type: "string" } },
						},
					},
					opts,
				);
				await ctx.mcpReq.notify({
					method: "notifications/progress",
					params: {
						progressToken: r.params._meta?.progressToken ?? "fixture",
						progress: 1,
						total: 1,
					},
				});
				callbacks.push(answer.action);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({ roots: roots.roots, sample, answer }),
						},
					],
				};
			});
			s.setRequestHandler("resources/list", async () => ({
				resources: [{ uri: "docs://one", name: "One" }],
			}));
			s.setRequestHandler("resources/subscribe", async (r) => {
				subscribed.add(r.params.uri);
				return {};
			});
			s.setRequestHandler("resources/unsubscribe", async (r) => {
				subscribed.delete(r.params.uri);
				return {};
			});
			const transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: randomUUID,
			});
			await s.connect(transport);
			upstream = { server: s, transport, subscribed };
			upstreams.push(upstream);
		}
		return upstream
			? upstream.transport.handleRequest(req)
			: new Response(null, { status: 404 });
	};
	return {
		request,
		requests,
		aborted: () => aborted,
		seen,
		callbacks,
		upstreams,
		async publish() {
			for (const e of upstreams)
				if (e.subscribed.has("docs://one"))
					await e.server.sendResourceUpdated({ uri: "docs://one" });
		},
		async close() {
			await Promise.all(upstreams.map((e) => e.server.close()));
		},
	};
}

export async function startSessionFixture() {
	const f = sessionFixture(),
		http = await serveFixture(f.request);
	return {
		...f,
		url: http.url,
		close: async () => {
			await f.close();
			await http.close();
		},
	};
}

export async function subscriptionFixture(legacySse = false) {
	const bus = new InMemoryServerEventBus(),
		calls: { method: string; params?: Record<string, unknown> }[] = [];
	const sources = new Map<
		string,
		{
			server: Server;
			transport: Transport;
			subscribed: Set<string>;
			end(): void;
		}
	>();
	let disconnects = 0;
	const makeServer = (subscribed?: Set<string>) => {
		const s = new Server(
			{ name: "notifications-fixture", version: "1" },
			{
				capabilities: {
					tools: { listChanged: true },
					prompts: { listChanged: true },
					resources: { listChanged: true, subscribe: true },
				},
			},
		);
		s.setRequestHandler("tools/list", async () => ({
			tools: [{ name: "echo", inputSchema: { type: "object" } }],
		}));
		s.setRequestHandler("tools/call", async (r, ctx) => ({
			content: [
				{
					type: "text",
					text: r.params.arguments?.ask
						? JSON.stringify(
								await s.listRoots({}, { relatedRequestId: ctx.mcpReq.id }),
							)
						: String(r.params.arguments?.text ?? "echo"),
				},
			],
		}));
		s.setRequestHandler("resources/list", async () => ({
			resources: [{ uri: "docs://one", name: "One" }],
		}));
		s.setRequestHandler("resources/read", async () => ({
			contents: [{ uri: "docs://one", text: "one" }],
		}));
		s.setRequestHandler("prompts/list", async () => ({
			prompts: [{ name: "review" }],
		}));
		s.setRequestHandler("resources/subscribe", async (r) => {
			subscribed?.add(r.params.uri);
			return {};
		});
		s.setRequestHandler("resources/unsubscribe", async (r) => {
			subscribed?.delete(r.params.uri);
			return {};
		});
		return s;
	};
	const createHandler = () =>
		createMcpHandler(() => makeServer(), {
			bus,
			legacy: "reject",
			keepAliveMs: 0,
		});
	let handler = createHandler();
	const http = await serveFixture(async (i, init) => {
		const req = toRequest(i, init);
		if (!legacySse) {
			const body = await req
				.clone()
				.json()
				.catch(() => ({}));
			calls.push({ method: body.method, params: body.params });
			return handler.fetch(req);
		}
		if (req.method === "GET") {
			const id = randomUUID(),
				subscribed = new Set<string>(),
				s = makeServer(subscribed),
				enc = new TextEncoder();
			let ctrl!: ReadableStreamDefaultController<Uint8Array>,
				ended = false;
			const onAbort = () => void s.close();
			const end = () => {
				if (ended) return;
				ended = true;
				disconnects++;
				sources.delete(id);
				try {
					ctrl.close();
				} catch {}
				req.signal.removeEventListener("abort", onAbort);
			};
			const transport: Transport = {
				async start() {},
				async send(msg: JSONRPCMessage) {
					if (!ended)
						ctrl.enqueue(
							enc.encode(`event: message\ndata: ${JSON.stringify(msg)}\n\n`),
						);
				},
				async close() {
					end();
					transport.onclose?.();
				},
			};
			const stream = new ReadableStream<Uint8Array>({
				start(v) {
					ctrl = v;
					ctrl.enqueue(
						enc.encode(`event: endpoint\ndata: /messages?sessionId=${id}\n\n`),
					);
				},
				cancel() {
					void s.close();
				},
			});
			await s.connect(transport);
			sources.set(id, { server: s, transport, subscribed, end });
			req.signal.addEventListener("abort", onAbort, { once: true });
			if (req.signal.aborted) onAbort();
			return new Response(stream, {
				headers: { "Content-Type": "text/event-stream" },
			});
		}
		const src = sources.get(
			new URL(req.url).searchParams.get("sessionId") ?? "",
		);
		if (!src) return new Response(null, { status: 404 });
		const msg = await req.json();
		calls.push({ method: msg.method, params: msg.params });
		src.transport.onmessage?.(msg);
		return new Response(null, { status: 202 });
	});
	return {
		url: http.url,
		calls,
		bus,
		sources,
		disconnects: () => disconnects,
		async publish(event: ServerEvent) {
			if (!legacySse) return void bus.publish(event);
			for (const s of sources.values()) {
				if (event.kind === "resource_updated") {
					if (s.subscribed.has(event.uri))
						await s.server.sendResourceUpdated({ uri: event.uri });
				} else if (event.kind === "tools_list_changed")
					await s.server.sendToolListChanged();
				else if (event.kind === "prompts_list_changed")
					await s.server.sendPromptListChanged();
				else await s.server.sendResourceListChanged();
			}
		},
		async disconnect() {
			await handler.close();
			handler = createHandler();
			await Promise.all([...sources.values()].map((s) => s.server.close()));
		},
		async close() {
			await handler.close();
			await Promise.all([...sources.values()].map((s) => s.server.close()));
			await http.close();
		},
	};
}
