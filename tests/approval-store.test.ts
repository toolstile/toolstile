import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createORPCClient,
	type RouterClient,
	RPCHandler,
	RPCLink,
} from "../apps/web/test-support/setup-rpc";
import {
	APPROVAL_PENDING_LIMIT,
	ApprovalLimitError,
	type ApprovalRow,
	createApprovalRouter,
	createApprovalStore,
} from "../packages/api/src/approval-server";
import { secretBox } from "../packages/auth/src/index";
import type { Pool } from "../packages/database/src/sql";
import { transaction } from "../packages/database/src/transaction";
import {
	type ApprovalParameters,
	approvalRequest,
	emptyRules,
	type Upstream,
} from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)("PostgreSQL approval store", () => {
	let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let approvals: ReturnType<typeof createStore>;
	const box = secretBox("b".repeat(64));
	const scope = randomUUID(),
		otherScope = randomUUID(),
		reviewer = randomUUID(),
		requester = randomUUID(),
		agent = randomUUID();
	const reviewerActor = { userId: reviewer, scopeId: scope, sessionId: "s" };
	const requesterActor = { userId: requester, scopeId: scope, sessionId: "s" };
	const binding = {
		scopeId: scope,
		requesterId: requester,
		agentId: agent,
		agentLabel: "Laptop agent",
	};
	const live: { upstream: Upstream; reviewers: Set<string> } = {
		upstream: {
			id: "connection-1",
			label: "Tracker",
			url: "https://tracker.example/mcp",
			transport: "http",
			headers: {},
			identityKey: "grant-1",
			rules: [{ ...emptyRules(), requireApproval: ["create_issue"] }],
		},
		reviewers: new Set([reviewer]),
	};
	let validationDelay = 0;

	function createStore(pool: Pool) {
		return createApprovalStore({
			pool,
			table: "approval_fixture",
			box,
			secret: "b".repeat(64),
			fences: (scopeId) => [
				{ rank: 1, key: `fixture-scope:${scopeId}`, shared: true },
			],
			canReview: async (ex, actor) => {
				await ex.query("select 1");
				return live.reviewers.has(actor.userId);
			},
			validate: async (ex, r, params) => {
				await ex.query("select 1");
				if (validationDelay)
					await new Promise((res) => setTimeout(res, validationDelay));
				if (r.decidedBy && !live.reviewers.has(r.decidedBy)) return false;
				return approvalRequest(live.upstream, params);
			},
			reviewUrl: async (r, ex) => {
				await ex.query("select 1");
				return `/app/approvals?approvalId=${r.id}`;
			},
		});
	}

	const params = (title = "Private title"): ApprovalParameters => ({
		name: "create_issue",
		arguments: { title },
	});
	const req = (title?: string) => approvalRequest(live.upstream, params(title));
	const rt = (agentId = agent) => approvals.runtime({ ...binding, agentId });
	const row = async (id: string) =>
		(
			await database.pool.query<ApprovalRow>(
				"select * from approval_fixture where id = $1",
				[id],
			)
		).rows[0];
	async function approvedClaim(title: string, op: string) {
		const p = await rt().begin(req(title), "op-req");
		await approvals.services.decideApproval(reviewerActor, {
			id: p.id,
			decision: "approve",
		});
		expect((await rt().begin(req(title), op)).kind).toBe("permit");
		return p.id;
	}

	beforeAll(async () => {
		database = await createAccountTestDatabase();
		await database.pool.query(
			"CREATE TABLE approval_fixture (LIKE tool_approvals INCLUDING DEFAULTS INCLUDING INDEXES)",
		);
		await database.pool.query(
			"CREATE UNIQUE INDEX approval_fixture_active ON approval_fixture(\"scopeId\",\"agentId\",fingerprint) WHERE status IN ('pending','approved','claimed')",
		);
		approvals = createStore(database.pool);
	});
	afterAll(async () => {
		await database?.close();
	});

	it("encrypts pending requests, enforces roles/scopes, claims once concurrently and releases/consumes", async () => {
		const first = await rt().begin(req(), "op-1");
		expect(first).toMatchObject({
			kind: "pending",
			reviewUrl: expect.stringContaining("approvalId="),
		});
		expect((await rt().begin(req(), "op-2")).id).toBe(first.id);
		const stored = await row(first.id);
		expect(JSON.stringify(stored)).not.toContain("Private title");
		expect(stored.fingerprint).not.toBe(
			createHash("sha256").update(req().binding).digest("base64url"),
		);

		expect(
			(await approvals.services.approvalDetail(reviewerActor, first.id))
				.canDecide,
		).toBe(true);
		expect(
			(await approvals.services.approvalDetail(requesterActor, first.id))
				.parameters,
		).toBeUndefined();
		await expect(
			approvals.services.approvalDetail(
				{ ...reviewerActor, scopeId: otherScope },
				first.id,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			approvals.services.decideApproval(requesterActor, {
				id: first.id,
				decision: "approve",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await approvals.services.decideApproval(reviewerActor, {
			id: first.id,
			decision: "approve",
		});
		const race = await Promise.all(
			Array.from({ length: 5 }, (_, i) => rt().begin(req(), `r-${i}`)),
		);
		expect(race.filter((r) => r.kind === "permit")).toHaveLength(1);
		expect(race.filter((r) => r.kind === "busy")).toHaveLength(4);
		const winner = `r-${race.findIndex((r) => r.kind === "permit")}`;

		await rt().release(first.id, winner);
		expect((await row(first.id)).status).toBe("approved");
		expect((await rt().begin(req(), "op-c")).kind).toBe("permit");

		await expect(
			transaction(database.pool, async (tx) => {
				await approvals.consume(binding, first.id, "op-c", tx);
				throw new Error("rollback");
			}),
		).rejects.toThrow("rollback");
		expect((await row(first.id)).status).toBe("claimed");

		await transaction(database.pool, (tx) =>
			approvals.consume(binding, first.id, "op-c", tx),
		);
		expect(await row(first.id)).toMatchObject({
			status: "consumed",
			encryptedRequest: null,
		});
		await rt().settle(first.id, "op-c", "consumed");
		await expect(rt().settle(first.id, "other", "consumed")).rejects.toThrow(
			/no longer available/,
		);
	});

	it("handles denials, wall-clock expiry, lock-wait expiry and binding/reviewer invalidation", async () => {
		const denied = await rt().begin(req("Deny"), "op-1");
		await approvals.services.decideApproval(reviewerActor, {
			id: denied.id,
			decision: "deny",
		});
		expect(await row(denied.id)).toMatchObject({
			status: "denied",
			encryptedRequest: null,
		});
		expect((await rt().begin(req("Deny"), "op-2")).kind).toBe("denied");

		const expId = await approvedClaim("Clock", "op-clk");
		await database.pool.query(
			"update approval_fixture set \"expiresAt\"=clock_timestamp() + interval '100 milliseconds' where id=$1",
			[expId],
		);
		validationDelay = 200;
		try {
			await expect(rt().settle(expId, "op-clk", "consumed")).rejects.toThrow(
				/no longer available/,
			);
		} finally {
			validationDelay = 0;
		}
		expect(await row(expId)).toMatchObject({
			status: "expired",
			encryptedRequest: null,
		});

		const orig = live.upstream;
		const rot = await rt().begin(req("Rotate"), "op-r1");
		live.upstream = { ...orig, identityKey: "grant-2" };
		await expect(
			approvals.services.decideApproval(reviewerActor, {
				id: rot.id,
				decision: "approve",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await row(rot.id)).toMatchObject({
			status: "invalidated",
			encryptedRequest: null,
		});
		live.upstream = orig;

		const revId = await approvedClaim("Rev", "op-rv");
		live.reviewers.delete(reviewer);
		try {
			await expect(rt().settle(revId, "op-rv", "consumed")).rejects.toThrow(
				/no longer available/,
			);
		} finally {
			live.reviewers.add(reviewer);
		}
		expect((await row(revId)).status).toBe("invalidated");
	});

	it("enforces pending limits, search listing, cleanup and dashboard-only RPC router", async () => {
		const bounded = randomUUID();
		const m1 = approvals.runtime({
			...binding,
			scopeId: bounded,
			agentId: "a",
		});
		const m2 = approvals.runtime({
			...binding,
			scopeId: bounded,
			agentId: "b",
		});
		for (let i = 0; i < APPROVAL_PENDING_LIMIT; i++)
			await (i % 2 ? m1 : m2).begin(req(`n${i}`), "op");
		await expect(m1.begin(req("over"), "op")).rejects.toBeInstanceOf(
			ApprovalLimitError,
		);

		expect(
			(
				await approvals.services.listApprovals(reviewerActor, {
					status: "all",
					query: "create",
				})
			).total,
		).toBeGreaterThan(0);
		expect(
			(
				await approvals.services.listApprovals(
					{ userId: randomUUID(), scopeId: scope },
					{ status: "all" },
				)
			).total,
		).toBe(0);

		await expect(approvals.cleanup(0)).rejects.toThrow(/1 to 3650/);
		const old = await rt().begin(req("Old"), "op-o");
		await approvals.services.decideApproval(reviewerActor, {
			id: old.id,
			decision: "deny",
		});
		await database.pool.query(
			"update approval_fixture set \"settledAt\"=now() - interval '31 days' where id=$1",
			[old.id],
		);
		expect((await approvals.cleanup(30)).deleted).toBeGreaterThanOrEqual(1);
		expect(await row(old.id)).toBeUndefined();
		// Cleanup works in bounded batches; a later run continues where one stopped.
		const settled: string[] = [];
		for (let index = 0; index < 5; index++) {
			const request = await rt().begin(req(`Batch ${index}`), `op-b${index}`);
			await approvals.services.decideApproval(reviewerActor, {
				id: request.id,
				decision: "deny",
			});
			settled.push(request.id);
		}
		await database.pool.query(
			"update approval_fixture set \"settledAt\"=now() - interval '31 days' where id in (select value from jsonb_array_elements_text($1))",
			[JSON.stringify(settled)],
		);
		expect(
			(await approvals.cleanup(30, { batch: 2, batches: 1 })).deleted,
		).toBe(2);
		expect(
			(await approvals.cleanup(30, { batch: 2, batches: 10 })).deleted,
		).toBe(3);
		for (const id of settled) expect(await row(id)).toBeUndefined();

		const handler = new RPCHandler(createApprovalRouter());
		const rpc = (context: Record<string, unknown>) =>
			createORPCClient<RouterClient<ReturnType<typeof createApprovalRouter>>>(
				new RPCLink({
					url: "http://localhost/rpc",
					fetch: async (input, init) =>
						(
							await handler.handle(new Request(input, init), {
								prefix: "/rpc",
								context: context as never,
							})
						).response ?? new Response(null, { status: 404 }),
				}),
			);
		await expect(
			rpc({
				actor: reviewerActor,
				services: approvals.services,
				dashboardSession: false,
			}).listApprovals({}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			rpc({
				actor: reviewerActor,
				services: approvals.services,
				dashboardSession: true,
			}).listApprovals({ status: "all" }),
		).resolves.toMatchObject({ total: expect.any(Number) });
	});
});
