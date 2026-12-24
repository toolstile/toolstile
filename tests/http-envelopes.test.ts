import { RULES_INPUT_MAX_BYTES, rulesInput } from "@toolstile/api/contract";
import {
	createCommonRouter,
	createRpcHandler,
	rpcCallerError,
	type Services,
} from "@toolstile/api/server";
import { expect, it, vi } from "vitest";
import { ORPCError } from "../apps/web/test-support/setup-rpc";
import {
	createAgentConsentHandler,
	createMcpHttpHandler,
	createUpstreamOAuthHttpHandlers,
} from "../packages/auth/src/http";
import {
	DestinationError,
	type Runtime,
	UpstreamUnavailableError,
} from "../packages/gateway/src/index";
import { capturedLogs } from "./assertions";

const origin = "https://example.invalid";
const session = { user: { id: "user" }, session: { id: "session" } };
const rpc = (services: Partial<Services> = {}) =>
	createRpcHandler({
		origin,
		router: createCommonRouter(),
		resolveActor: async () => ({ userId: "user", scopeId: "user" }),
		context: (actor) => ({ actor, services: services as Services }),
		mapError: () => new Response(null, { status: 500 }),
	});
const consent = (list = vi.fn(async () => ({ devices: [], agents: [] }))) =>
	createAgentConsentHandler({
		origin,
		secret: "fixture",
		clientName: async () => null,
		browserDevice: { lookup: async () => null, bind: async () => {} },
		session: async () => session,
		resolveActor: async () => ({ userId: "user" }),
		list,
		addDevice: async () => ({ id: "device" }),
		addAgent: async () => ({ id: "agent" }),
		resolveReference: async () => "reference",
		describeReference: async () => ({
			agentLabel: "Agent",
			deviceLabel: "Device",
		}),
		selection: { save: async () => {}, lookup: async () => undefined },
	});

it("enforces RPC origin, GET-mutation 405, caller error mapping (401/403/503) and body size limits", async () => {
	const resolveActor = vi.fn(async () => {
		throw new Error("fixture");
	});
	const guarded = createRpcHandler({
		origin,
		router: {},
		resolveActor,
		context: () => ({}),
		mapError: () => new Response("Mapped", { status: 401 }),
	});
	for (const headers of [{}, { origin: "https://other.invalid" }] as Record<
		string,
		string
	>[])
		expect(
			(
				await guarded(
					new Request(`${origin}/api/rpc`, { method: "POST", headers }),
				)
			).status,
		).toBe(403);
	expect(resolveActor).not.toHaveBeenCalled();
	expect(
		(
			await guarded(
				new Request(`${origin}/api/rpc`, {
					method: "POST",
					headers: { origin },
				}),
			)
		).status,
	).toBe(401);

	const log = vi.fn();
	const errStatus = async (e: unknown) =>
		(
			await createRpcHandler({
				origin,
				router: {},
				resolveActor: async () => {
					throw e;
				},
				context: () => ({}),
				mapError: (f) => rpcCallerError(f, log),
			})(new Request(`${origin}/api/rpc/snapshot`))
		).status;
	expect(await errStatus(new ORPCError("UNAUTHORIZED"))).toBe(401);
	expect(await errStatus(new ORPCError("FORBIDDEN"))).toBe(403);
	expect(log).not.toHaveBeenCalled();
	const unavailable = Object.assign(new Error("connect ECONNREFUSED secret"), {
		code: "ECONNREFUSED",
	});
	expect(await errStatus(unavailable)).toBe(503);
	expect(await errStatus(new ORPCError("INTERNAL_SERVER_ERROR"))).toBe(503);
	expect(await rpcCallerError(unavailable, () => {}).text()).not.toContain(
		"secret",
	);

	const revokeAgent = vi.fn(async () => {});
	const h = rpc({ revokeAgent });
	expect(
		(
			await h(
				new Request(
					`${origin}/api/rpc/revokeAgent?data=${encodeURIComponent(JSON.stringify({ json: { id: "a" } }))}`,
					{ headers: { origin: "https://other.invalid" } },
				),
			)
		).status,
	).toBe(405);
	expect(revokeAgent).not.toHaveBeenCalled();
	expect(
		(
			await h(
				new Request(`${origin}/api/rpc/renameDevice`, {
					method: "POST",
					headers: { origin, "content-type": "application/json" },
					body: `{"json":"${"x".repeat(1024 * 1024)}"}`,
				}),
			)
		).status,
	).toBe(413);
	expect(
		(
			await h(
				new Request(`${origin}/api/rpc/renameDevice`, {
					method: "POST",
					headers: { origin, "content-type": "application/json" },
					body: '{"json":{"id":1}}',
				}),
			)
		).status,
	).toBe(400);
});

it.each([
	["three-byte", "\u20ac"],
	["surrogate", "\ud800"],
	["escaped", '"\\'],
])(
	"accepts max schema-valid grant in %s and rejects oversized payloads",
	async (_n, unit) => {
		const names = Array.from({ length: 1000 }, (_, i) =>
			`${i}`.padStart(256, unit),
		);
		const rules = {
			full: false,
			allow: { tools: names, resources: names, prompts: names },
			block: { tools: names, resources: names, prompts: names },
			requireApproval: names,
		};
		expect(rulesInput.safeParse(rules).success).toBe(true);
		const body = JSON.stringify({
			json: {
				from: { agentId: "agent", connectionId: "connection", version: null },
				rules,
			},
		});
		expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
			RULES_INPUT_MAX_BYTES,
		);
		const saveGrant = vi.fn(async () => {});
		const h = rpc({ saveGrant });
		const post = (p: string, b: string) =>
			h(
				new Request(`${origin}/api/rpc/${p}`, {
					method: "POST",
					headers: { origin, "content-type": "application/json" },
					body: b,
				}),
			);
		expect((await post("saveGrant", body)).status).toBe(200);
		expect(saveGrant).toHaveBeenCalledOnce();
		expect((await post("renameDevice", body)).status).toBe(413);
		expect(
			(
				await post(
					"saveGrant",
					`{"json":"${"x".repeat(RULES_INPUT_MAX_BYTES + 64 * 1024)}"}`,
				)
			).status,
		).toBe(413);
	},
);

it("enforces consent origin, body size, error masking and upstream OAuth callback headers", async () => {
	const list = vi.fn(async () => ({ devices: [], agents: [] }));
	const h = consent(list);
	expect((await h(new Request(`${origin}/consent`))).status).toBe(200);
	expect(
		(
			await h(
				new Request(`${origin}/consent`, {
					method: "POST",
					headers: { origin: "https://other.invalid" },
				}),
			)
		).status,
	).toBe(403);
	expect(
		(
			await h(
				new Request(`${origin}/consent`, {
					method: "POST",
					headers: { origin },
					body: JSON.stringify({ oauth_query: "x".repeat(70 * 1024) }),
				}),
			)
		).status,
	).toBe(413);
	expect(
		await (
			await h(
				new Request(`${origin}/consent`, {
					method: "POST",
					headers: { origin },
					body: JSON.stringify({ oauth_query: "unsigned" }),
				}),
			)
		).json(),
	).toEqual({
		message:
			"Authorization request is invalid or expired. Start sign-in again.",
	});
	expect(
		await (
			await h(
				new Request(`${origin}/consent`, {
					method: "POST",
					headers: { origin },
					body: "{}",
				}),
			)
		).json(),
	).toEqual({
		message:
			"Invalid authorization request. Check your selection and try again.",
	});

	list.mockRejectedValueOnce(
		new Error("duplicate key violates secret_constraint"),
	);
	const failed = await h(new Request(`${origin}/consent`));
	expect(failed.status).toBe(400);
	expect(await failed.json()).toEqual({
		message: "Authorization failed. Try again.",
	});
	expect(failed.headers.get("cache-control")).toBe("no-store");

	const warnings = capturedLogs("warn");
	const finish = vi.fn(async () => ({ reference: "selected" }));
	const oauth = createUpstreamOAuthHttpHandlers({
		session: async () => session,
		metadata: () => ({ client_name: "Fixture" }),
		finish,
		successLocation: (c) => `/connections?selected=${c.reference}`,
	});
	const cb = await oauth.callback(
		new Request(`${origin}/callback?state=s&code=c&iss=i`),
	);
	expect(cb.headers.get("location")).toBe("/connections?selected=selected");
	expect(cb.headers.get("cache-control")).toBe("no-store");
	expect(cb.headers.get("referrer-policy")).toBe("no-referrer");
	expect(oauth.metadata().headers.get("cache-control")).toBe(
		"public, max-age=3600",
	);
	finish.mockRejectedValueOnce(new Error("fixture"));
	expect(
		(await oauth.callback(new Request(`${origin}/callback`))).headers.get(
			"location",
		),
	).toBe("/app/connections?oauth=failed");
	expect(warnings()).toEqual([["MCP sign-in callback failed", "Error"]]);
});

it("enforces MCP bearer expiry, origin, ingress rejection, and specific RPC validation/network messages", async () => {
	const row = {
		auth: { expiresAt: new Date(0) as Date | null, revokedAt: null },
		device: { revokedAt: null },
	};
	const resolveRuntime = vi.fn(async () => ({}) as Runtime),
		ingress = vi.fn(async () => {});
	const mcp = createMcpHttpHandler({
		origin,
		auth: { options: { baseURL: origin } } as Parameters<
			typeof createMcpHttpHandler
		>[0]["auth"],
		resolveAuthorization: async () => row,
		resolveRuntime,
		ingress,
		handle: async () => {
			throw new Error("fixture");
		},
		mapError: (_e, mode) =>
			Response.json({ mode }, { status: mode === "token" ? 500 : 403 }),
	});
	const authReq = (extra: Record<string, string> = {}) =>
		new Request(`${origin}/mcp`, {
			headers: { authorization: "Bearer ts_fixture", ...extra },
		});
	expect((await mcp(authReq())).status).toBe(401);
	expect(resolveRuntime).not.toHaveBeenCalled();
	row.auth.expiresAt = null;
	expect((await mcp(authReq())).status).toBe(500);
	expect((await mcp(authReq({ origin: "https://other.invalid" }))).status).toBe(
		403,
	);

	const dispatch = vi.fn(async () => new Response("Unexpected"));
	const limited = createMcpHttpHandler({
		origin,
		auth: {} as Parameters<typeof createMcpHttpHandler>[0]["auth"],
		resolveAuthorization: async () => ({
			auth: { expiresAt: null, revokedAt: null },
			device: { revokedAt: null },
		}),
		resolveRuntime: async () => ({}) as Runtime,
		ingress: async () => {
			throw new Error("Limited");
		},
		handle: dispatch,
		mapError: (e) =>
			new Response(e instanceof Error ? e.message : "Denied", {
				status: 429,
				headers: { "Retry-After": "60" },
			}),
	});
	const res429 = await limited(authReq());
	expect(res429.status).toBe(429);
	expect(res429.headers.get("retry-after")).toBe("60");
	expect(dispatch).not.toHaveBeenCalled();

	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const h = rpc({
		addDevice: vi.fn(async () => ({ id: "d" })),
		addConnection: vi.fn(async () => {
			throw new DestinationError("fixture", "network");
		}),
		agentCatalog: vi.fn(async () => {
			throw new UpstreamUnavailableError(
				"https://mcp.example.com/mcp",
				"UND_ERR_CONNECT_TIMEOUT",
				{ cause: new TypeError("fetch failed") },
			);
		}),
		saveGrant: vi.fn(async () => {}),
	});
	const call = async (name: string, json: unknown) => {
		const r = await h(
			new Request(`${origin}/api/rpc/${name}`, {
				method: "POST",
				headers: { origin, "content-type": "application/json" },
				body: JSON.stringify({ json }),
			}),
		);
		return { status: r.status, message: (await r.json()).json?.message };
	};
	try {
		expect(await call("addDevice", { label: "   " })).toEqual({
			status: 400,
			message: "Enter a name.",
		});
		expect(await call("addDevice", { label: "evil\u202Ename" })).toMatchObject({
			status: 400,
		});
		expect(await call("addConnection", { url: "javascript:alert(1)" })).toEqual(
			{ status: 400, message: "Use an https:// address." },
		);
		expect(
			await call("addConnection", { url: "https://127.0.0.1:5432/mcp" }),
		).toEqual({
			status: 400,
			message: "Private and local network addresses can't be connected.",
		});
		expect(
			await call("agentCatalog", { agentId: "a", connectionId: "c" }),
		).toEqual({
			status: 424,
			message:
				"Couldn't reach example.com just now. Check that the server is online, then try again.",
		});
		expect(warn).toHaveBeenCalledWith(
			"MCP server unreachable",
			"UND_ERR_CONNECT_TIMEOUT",
		);
		expect(
			(
				await call("saveGrant", {
					from: { agentId: "a", connectionId: "c", version: null },
					rules: {
						full: false,
						allow: { tools: [" padded"], resources: [], prompts: [] },
						block: { tools: [], resources: [], prompts: [] },
					},
				})
			).status,
		).toBe(400);
		// A save that does not say which access it started from.
		expect(
			await call("saveGrant", {
				agentId: "a",
				connectionId: "c",
				rules: {
					full: false,
					allow: { tools: [], resources: [], prompts: [] },
					block: { tools: [], resources: [], prompts: [] },
				},
			}),
		).toEqual({
			status: 400,
			message: "Reload the page, then make this access change again.",
		});
	} finally {
		warn.mockRestore();
	}
});
