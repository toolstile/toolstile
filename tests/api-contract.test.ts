import {
	allAgentGrantInput,
	grantInput,
	removeAllAgentGrantInput,
} from "@toolstile/api/contract";
import type {
	AccountClient,
	AccountSecurityClient,
	AllAgentGrantClient,
	ManagementClient,
} from "@toolstile/api/client";
import {
	type AccountSecurityServices,
	type AccountServices,
	type AllAgentGrantServices,
	createAccountRouter,
	createAccountSecurityRouter,
	createAllAgentGrantRouter,
	createCommonRouter,
	type Services,
} from "@toolstile/api/server";
import { describe, expect, it, vi } from "vitest";
import {
	call,
	createORPCClient,
	RPCHandler,
	RPCLink,
} from "../apps/web/test-support/setup-rpc";
import { activityOrigin } from "../packages/database/src/activity-origin";
import { emptyRules } from "../packages/gateway/src/index";

const actor = { userId: "owner", scopeId: "owner" };
const extra = { adapterOnlyField: "must stay inside the adapter" };
const addAgent = vi.fn(async () => ({
	id: "agent",
	token: "issued-token",
	...extra,
}));
const changePassword = vi.fn(async (_actor: unknown, _input: unknown) => {});
const services = {
	debugStatus: async () => ({
		sessions: [],
		payloads: [],
		activityRetentionDays: 30,
		payloadRetentionHours: 24,
		...extra,
	}),
	startDebug: async () => ({ id: "debug", ...extra }),
	extendDebug: async () => ({ ok: true, ...extra }),
	stopDebug: async () => ({ ok: true, ...extra }),
	debugPayload: async () => ({
		arguments: {},
		result: {},
		truncated: false,
		...extra,
	}),
	agentCatalog: async () => ({ tools: [], ...extra }),
	testTool: async () => ({
		isError: false,
		preview: "ok",
		truncated: false,
		...extra,
	}),
	startConnectionOAuth: async () => ({
		url: "https://example.invalid/oauth",
		...extra,
	}),
	snapshot: async () => ({
		user: {
			name: "Owner",
			email: "owner@example.invalid",
			operator: false,
			...extra,
		},
		connections: [],
		devices: [],
		agents: [],
		grants: [],
		allAgentGrants: [],
		activity: [],
		...extra,
	}),
	activityRequest: async (_a: unknown, id: string) =>
		id === "request"
			? {
					id,
					agent: "Agent",
					connection: "Connection",
					origin: "agent" as const,
					method: "tools/call",
					target: null,
					outcome: "forwarded",
					durationMs: 1,
					createdAt: "2026-11-19T00:00:00.000Z",
					...extra,
				}
			: null,
	addConnection: async () => ({
		id: "connection",
		label: "Connection",
		url: "https://mcp.example.com/mcp",
		transport: "http" as const,
		authentication: "headers" as const,
		status: "reachable",
		...extra,
	}),
	removeConnection: async () => {},
	addDevice: async () => ({ id: "device", ...extra }),
	addAgent,
	renameDevice: async () => {},
	renameAgent: async () => {},
	revokeAgent: async () => {},
	revokeDevice: async () => {},
	saveGrant: async () => {},
	verify: async () => ({
		tools: ["tool"],
		resources: [],
		prompts: [],
		descriptions: [
			{
				capability: "tools",
				name: "tool",
				description: "Does a thing",
				...extra,
			},
		],
		hints: [{ name: "tool", readOnly: true, ...extra }],
		...extra,
	}),
	accountStatus: async () => ({
		identifier: "owner",
		providers: ["credential"],
		recoveryCodesRemaining: 4,
		recoveryWindowDays: 30,
		...extra,
	}),
	rotateRecoveryCodes: async () => ({
		codes: ["issued-recovery-code"],
		...extra,
	}),
	deleteAccount: async () => ({
		purgeAfter: "2026-11-20T00:00:00.000Z",
		...extra,
	}),
	changePassword,
	signOutOtherSessions: async () => {},
	saveAllAgentGrant: async () => {},
	removeAllAgentGrant: async () => {},
} satisfies Services &
	AccountServices &
	AccountSecurityServices &
	AllAgentGrantServices;

type Ctx = { actor: typeof actor; services: typeof services };
const link = (router: ConstructorParameters<typeof RPCHandler<Ctx>>[0]) => {
	const handler = new RPCHandler<Ctx>(router);
	return new RPCLink({
		url: "https://example.invalid/api/rpc",
		fetch: async (req) =>
			(
				await handler.handle(new Request(req), {
					prefix: "/api/rpc",
					context: { actor, services },
				})
			).response ?? new Response("Not found", { status: 404 }),
	});
};
const common = createCommonRouter();
const client = createORPCClient<ManagementClient>(link(common));
const catalog = { agentId: "agent", connectionId: "connection" };

describe("management response boundaries", () => {
	it("strips adapter-only fields on mutations, reads and composed routers while keeping defaults", async () => {
		expect(
			await client.addConnection({ url: "https://example.invalid/mcp" }),
		).toEqual({
			id: "connection",
			label: "Connection",
			url: "https://mcp.example.com/mcp",
			transport: "http",
			authentication: "headers",
			status: "reachable",
		});
		expect(await client.addDevice({ label: "Device" })).toEqual({
			id: "device",
		});
		expect(
			await client.addAgent({ label: "Agent", deviceId: "device" }),
		).toEqual({ id: "agent", token: "issued-token" });
		expect(addAgent).toHaveBeenLastCalledWith(actor, {
			label: "Agent",
			deviceId: "device",
			expiresInDays: 90,
		});
		expect(await client.verify({ id: "connection" })).toEqual({
			tools: ["tool"],
			resources: [],
			prompts: [],
			descriptions: [
				{ capability: "tools", name: "tool", description: "Does a thing" },
			],
			hints: [{ name: "tool", readOnly: true }],
		});
		expect(await client.snapshot()).toEqual({
			user: { name: "Owner", email: "owner@example.invalid", operator: false },
			connections: [],
			devices: [],
			agents: [],
			grants: [],
			allAgentGrants: [],
			activity: [],
		});
		expect(await client.debugStatus()).toEqual({
			sessions: [],
			payloads: [],
			activityRetentionDays: 30,
			payloadRetentionHours: 24,
		});
		expect(await client.debugPayload({ id: "debug" })).toEqual({
			arguments: {},
			result: {},
			truncated: false,
		});
		expect(await client.activityRequest({ id: "request" })).toEqual({
			id: "request",
			agent: "Agent",
			connection: "Connection",
			origin: "agent",
			method: "tools/call",
			target: null,
			outcome: "forwarded",
			durationMs: 1,
			createdAt: "2026-11-19T00:00:00.000Z",
		});
		expect(await client.activityRequest({ id: "other" })).toBeNull();
		await expect(client.activityRequest({ id: "" })).rejects.toThrow();
		expect(
			await client.testTool({ ...catalog, name: "tool", arguments: {} }),
		).toEqual({ isError: false, preview: "ok", truncated: false });

		const caps = createORPCClient<AccountClient & AllAgentGrantClient>(
			link({ ...createAccountRouter(), ...createAllAgentGrantRouter() }),
		);
		expect(await caps.accountStatus()).toEqual({
			identifier: "owner",
			providers: ["credential"],
			recoveryCodesRemaining: 4,
			recoveryWindowDays: 30,
		});
		expect(await caps.rotateRecoveryCodes()).toEqual({
			codes: ["issued-recovery-code"],
		});
		expect(await caps.deleteAccount({ confirmation: "DELETE" })).toEqual({
			purgeAfter: "2026-11-20T00:00:00.000Z",
		});
		expect(
			await caps.saveAllAgentGrant({
				from: { connectionId: "connection", version: null },
				rules: emptyRules(),
			}),
		).toEqual({ ok: true });
	});

	it("checks a new password and keeps agents connected unless asked", async () => {
		const security = createORPCClient<AccountSecurityClient>(
			link(createAccountSecurityRouter()),
		);
		const input = {
			currentPassword: "current-password",
			newPassword: "a-new-password",
		};
		expect(await security.changePassword(input)).toEqual({ ok: true });
		expect(changePassword).toHaveBeenLastCalledWith(actor, {
			...input,
			disconnectAgents: false,
		});
		for (const newPassword of ["too-short", " ".repeat(12), "x".repeat(129)])
			await expect(
				security.changePassword({ ...input, newPassword }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(changePassword).toHaveBeenCalledTimes(1);
		expect(await security.signOutOtherSessions()).toEqual({ ok: true });
	});

	it.each([
		"accountStatus",
		"rotateRecoveryCodes",
		"deleteAccount",
		"changePassword",
		"signOutOtherSessions",
		"saveAllAgentGrant",
		"removeAllAgentGrant",
	])("does not mount %s in the common router", async (name) => {
		expect(common).not.toHaveProperty(name);
		const res = await new RPCHandler(common).handle(
			new Request(`https://example.invalid/api/rpc/${name}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ json: {} }),
			}),
			{ prefix: "/api/rpc", context: { actor, services } },
		);
		expect(res.matched).toBe(false);
	});

	it("keeps access saves from passing between versions that disagree on the stored access", () => {
		const target = { agentId: "agent", connectionId: "connection" };
		const saves = [
			[grantInput, target],
			[allAgentGrantInput, target],
			[removeAllAgentGrantInput, target],
		] as const;
		for (const [input, from] of saves) {
			const body = { from: { ...from, version: null }, rules: emptyRules() };
			expect(input.safeParse(body).success).toBe(true);
			// A page from before versions sends the target beside the rules.
			for (const old of [
				{ ...from, rules: emptyRules() },
				{ ...body, from },
			])
				expect(input.safeParse(old).error?.issues[0].message).toBe(
					"Reload the page, then make this access change again.",
				);
			// A server from before versions needs the target there, so it refuses a newer page.
			expect(body).not.toHaveProperty("connectionId");
		}
	});

	it("derives activity origin and forwards AbortSignal to server checks", async () => {
		expect(activityOrigin("agent", "Dashboard")).toBe("agent");
		expect(activityOrigin(null, "Dashboard")).toBe("dashboard");
		expect(activityOrigin(null, "Dashboard test / Claude Code")).toBe(
			"dashboard",
		);
		expect(activityOrigin(null, "Claude Code")).toBe("agent");

		const spy = {
			verify: vi.fn(async () => ({ tools: [], resources: [], prompts: [] })),
			agentCatalog: vi.fn(async () => ({ tools: [] })),
			testTool: vi.fn(async () => ({
				isError: false,
				preview: "",
				truncated: false,
			})),
		};
		const opts = () => ({
			context: { actor, services: spy as unknown as Services },
			signal: new AbortController().signal,
		});
		const v = opts(),
			l = opts(),
			t = opts();
		await call(common.verify, { id: "c" }, v);
		expect(spy.verify).toHaveBeenCalledWith(actor, "c", v.signal);
		await call(common.agentCatalog, catalog, l);
		expect(spy.agentCatalog).toHaveBeenCalledWith(actor, catalog, l.signal);
		await call(
			common.testTool,
			{ ...catalog, name: "search", arguments: {} },
			t,
		);
		expect(spy.testTool).toHaveBeenCalledWith(
			actor,
			{ ...catalog, name: "search", arguments: {} },
			t.signal,
		);
	});
});
