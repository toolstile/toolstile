import { randomUUID } from "node:crypto";
import type { Actor, Snapshot } from "@toolstile/api/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createSetupRouter,
	createSetupService,
} from "../apps/web/src/server/setup";
import {
	createORPCClient,
	ORPCError,
	type RouterClient,
	RPCHandler,
	RPCLink,
} from "../apps/web/test-support/setup-rpc";
import {
	DestinationError,
	emptyRules,
	type Runtime,
} from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./account-database";

describe.skipIf(!process.env.DATABASE_URL)("persisted guided setup", () => {
	const first = randomUUID(),
		second = randomUUID();
	let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let refusal: DestinationError | undefined;
	let catalogRequests = 0,
		allowed = false,
		revoked = false,
		deleted = false,
		revision = "one";
	const actor: Actor = { userId: first, scopeId: first },
		other: Actor = { userId: second, scopeId: second };
	const baseInput = {
		client: "codex" as const,
		connectionId: "connection",
		agentId: "agent",
		step: "verify" as const,
		action: "save" as const,
	};

	const data = (c: Actor): Snapshot => ({
		user: { name: "Fixture", email: "fixture@test.invalid", operator: false },
		connections:
			c.userId === first
				? [
						{
							id: "connection",
							label: "Fixture",
							url: "https://example.invalid/mcp",
							transport: "http",
							status: "reachable",
							authentication: "headers",
							canManageAuthentication: true,
						},
					]
				: [],
		agents:
			c.userId === first && !deleted
				? [
						{
							id: "agent",
							label: "Fixture agent",
							deviceId: "device",
							revoked,
							canTest: true,
							expiresAt: null,
						},
					]
				: [],
		devices: [],
		grants: [],
		allAgentGrants: [],
		activity: [],
	});
	const deps = () => ({
		pool: storage.pool,
		authorize: async (c: Actor) => {
			if (
				!new Set<string>([first, second]).has(c.userId) ||
				c.scopeId !== c.userId
			)
				throw new ORPCError("FORBIDDEN");
		},
		services: {
			snapshot: async (c: Actor) => data(c),
			agentCatalog: async () => {
				if (!allowed || revoked) throw new ORPCError("FORBIDDEN");
				if (refusal) throw refusal;
				catalogRequests++;
				return { tools: [] };
			},
		},
		runtime: (): Runtime => ({
			authenticate: async () => {
				if (revoked) throw new ORPCError("FORBIDDEN");
			},
			connections: async () => {
				const rule = emptyRules();
				rule.full = allowed;
				return [
					{
						id: "connection",
						label: "Fixture",
						url: "https://example.invalid/mcp",
						transport: "http",
						headers: {},
						identityKey: revision,
						rules: [rule],
					},
				];
			},
			admit: async () => {},
			record: async () => {},
			validateDestination: async () => {},
		}),
	});
	const rpcClient = (current: Actor) => {
		const router = createSetupRouter(deps());
		const handler = new RPCHandler(router);
		return createORPCClient<RouterClient<typeof router>>(
			new RPCLink({
				url: "http://setup.test/api/rpc",
				fetch: async (req) =>
					(
						await handler.handle(new Request(req), {
							prefix: "/api/rpc",
							context: { actor: current },
						})
					).response ?? new Response("Not found", { status: 404 }),
			}),
		);
	};
	const record = async (row: {
		agentId: string | null;
		connectionId: string;
		origin: "agent" | "dashboard" | null;
		method?: string;
		outcome?: string;
		createdAt?: string;
	}) => {
		const id = randomUUID();
		await storage.pool.query(
			`INSERT INTO activity (id,"ownerId",agent,connection,"agentId","connectionId",origin,method,target,outcome,"durationMs","createdAt") VALUES ($1,$2,'Fixture agent','Fixture',$3,$4,$5,$6,'read',$7,1,$8)`,
			[
				id,
				first,
				row.agentId,
				row.connectionId,
				row.origin,
				row.method ?? "tools/call",
				row.outcome ?? "forwarded",
				row.createdAt ?? new Date().toISOString(),
			],
		);
		return id;
	};

	beforeAll(async () => {
		storage = await createAccountTestDatabase();
		await storage.pool.query(
			'INSERT INTO "user"(id,name,email) VALUES ($1,$2,$3),($4,$5,$6)',
			[
				first,
				"First",
				`${first}@test.invalid`,
				second,
				"Second",
				`${second}@test.invalid`,
			],
		);
	});
	afterAll(async () => {
		await storage?.close();
	});

	it("derives incomplete steps without probing, persists skip/resume and lists usable agents via RPC", async () => {
		const svc = createSetupService(deps());
		expect((await svc.status(actor)).completed).toEqual({
			connect: false,
			agent: false,
			access: false,
			verify: false,
			call: false,
		});
		expect((await svc.save(actor, baseInput)).completed).toEqual({
			connect: true,
			agent: true,
			access: false,
			verify: false,
			call: false,
		});
		expect(catalogRequests).toBe(0);
		await expect(
			svc.save(actor, { ...baseInput, action: "finish" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(svc.verify(actor, baseInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});

		await rpcClient(actor).saveSetup({
			...baseInput,
			step: "agent",
			action: "skip",
		});
		expect((await rpcClient(actor).setupStatus()).status).toBe("skipped");
		expect((await rpcClient(other).setupStatus()).status).toBe("active");
		await rpcClient(actor).saveSetup({
			...baseInput,
			step: "agent",
			action: "resume",
		});
		expect((await createSetupService(deps()).status(actor)).status).toBe(
			"active",
		);

		expect(await rpcClient(actor).setupAgents()).toEqual({
			agentIds: ["agent"],
		});
		expect(await rpcClient(other).setupAgents()).toEqual({ agentIds: [] });
		await expect(
			rpcClient({ userId: randomUUID(), scopeId: first }).setupAgents(),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		revoked = true;
		expect(await rpcClient(actor).setupAgents()).toEqual({ agentIds: [] });
		revoked = false;
	});

	it("enforces ownership, explicit verification, first-call derivation, revision invalidation, and stale/deleted cleanup", async () => {
		const svc = createSetupService(deps());
		await expect(svc.save(other, baseInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			svc.save(actor, { ...baseInput, connectionId: "foreign" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		allowed = true;
		expect((await svc.status(actor)).completed).toMatchObject({
			access: true,
			verify: false,
		});
		refusal = new DestinationError("fixture", "private");
		// The refused address keeps its own advice instead of "try again".
		await expect(svc.verify(actor, baseInput)).rejects.toBe(refusal);
		refusal = undefined;
		const verified = await svc.verify(actor, baseInput);
		expect(verified.completed.verify).toBe(true);
		expect(catalogRequests).toBe(1);

		// Non-qualifying activity rows
		await record({
			agentId: "agent",
			connectionId: "connection",
			origin: "agent",
			method: "tools/list",
		});
		await record({
			agentId: "agent",
			connectionId: "connection",
			origin: "dashboard",
		});
		await record({
			agentId: "agent",
			connectionId: "connection",
			origin: "agent",
			outcome: "denied",
		});
		expect((await svc.status(actor)).completed.call).toBe(false);

		const failed = await record({
			agentId: "agent",
			connectionId: "connection",
			origin: "agent",
			outcome: "upstream_error",
			createdAt: "2025-12-31T00:00:00Z",
		});
		expect((await svc.status(actor)).firstCall).toMatchObject({
			id: failed,
			failed: true,
		});
		const earliest = await record({
			agentId: "agent",
			connectionId: "connection",
			origin: "agent",
			createdAt: "2026-01-01T00:00:00Z",
		});
		const called = await svc.status(actor);
		expect(called.firstCall).toEqual({
			id: earliest,
			target: "read",
			createdAt: "2026-01-01T00:00:00.000Z",
			failed: false,
		});
		expect(await rpcClient(actor).setupFirstCall()).toEqual({
			firstCall: called.firstCall,
		});
		expect(await rpcClient(other).setupFirstCall()).toEqual({
			firstCall: null,
		});

		expect(
			(await svc.save(actor, { ...baseInput, action: "finish" })).status,
		).toBe("finished");
		revision = "two";
		expect((await svc.status(actor)).completed.verify).toBe(false);
		revoked = true;
		expect((await svc.status(actor)).completed.agent).toBe(false);

		revoked = false;
		deleted = true;
		expect(
			(await createSetupService(deps()).status(actor)).agentId,
		).toBeUndefined();
		const skipped = await svc.save(actor, {
			...baseInput,
			connectionId: "removed",
			agentId: "revoked",
			action: "skip",
		});
		expect(skipped).toMatchObject({
			status: "skipped",
			connectionId: undefined,
			agentId: undefined,
		});
	});
});
