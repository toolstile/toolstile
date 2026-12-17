import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createInstanceApprovals } from "../apps/web/src/server/approvals";
import { digest, issueToken, secretBox } from "../packages/auth/src/index";
import {
	approvalRequest,
	emptyRules,
	type Runtime,
} from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./account-database";

const observed = vi.hoisted(() => ({
	runtime: undefined as Runtime | undefined,
}));
vi.mock("../packages/gateway/src/index", async (original) => ({
	...(await original<typeof import("../packages/gateway/src/index")>()),
	testAgentTool: async (runtime: Runtime) => {
		observed.runtime = runtime;
		return { isError: false, preview: "", truncated: false };
	},
}));

describe.skipIf(!process.env.TEST_DATABASE_URL)(
	"instance approval HOST integration",
	() => {
		const key = "c".repeat(64),
			box = secretBox(key);
		let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
		let backend: typeof import("../apps/web/src/server/runtime");
		let host: ReturnType<typeof createInstanceApprovals>;

		beforeAll(async () => {
			storage = await createAccountTestDatabase();
			vi.stubEnv("DATABASE_URL", storage.url);
			vi.stubEnv("BETTER_AUTH_URL", "http://localhost:4310");
			vi.stubEnv("BETTER_AUTH_SECRET", "approval-host-local-secret-".repeat(3));
			vi.stubEnv("ENCRYPTION_KEY", key);
			vi.stubEnv("TOOLSTILE_TELEMETRY_URL", "");
			backend = await import("../apps/web/src/server/runtime");
			host = createInstanceApprovals({
				pool: backend.pool,
				box,
				secret: key,
				baseURL: "http://localhost:4310",
				toolReviews: async () => new Map(),
			});
		}, 30000);
		afterAll(async () => {
			await backend?.pool.end();
			await storage?.close();
			vi.unstubAllEnvs();
		});

		async function fixture() {
			const owner = randomUUID(),
				other = randomUUID(),
				device = randomUUID(),
				agent = randomUUID(),
				connection = randomUUID();
			for (const u of [owner, other]) {
				await backend.pool.query(
					'insert into "user"(id,name,email) values($1,$1,$2)',
					[u, `${u}@test.invalid`],
				);
				await backend.pool.query(
					'insert into session(id,token,"userId","expiresAt") values($1,$2,$3,now()+interval \'1 hour\')',
					[`session-${u}`, randomUUID(), u],
				);
			}
			await backend.pool.query(
				"insert into devices(id,\"ownerId\",label) values($1,$2,'Laptop')",
				[device, owner],
			);
			await backend.pool.query(
				'insert into agents(id,"ownerId","deviceId",label) values($1,$2,$3,\'Agent\')',
				[agent, owner, device],
			);
			const token = issueToken();
			await backend.pool.query(
				'insert into authorizations(id,"agentId","tokenHash") values($1,$2,$3)',
				[randomUUID(), agent, digest(token)],
			);
			await backend.pool.query(
				"insert into connections(id,\"ownerId\",label,url,\"encryptedHeaders\") values($1,$2,'Tracker','https://tracker.example/mcp',$3)",
				[
					connection,
					owner,
					box.encrypt({ Authorization: "Bearer local-only" }),
				],
			);
			await backend.pool.query(
				'insert into grants(id,"agentId","connectionId",rules) values($1,$2,$3,$4)',
				[
					randomUUID(),
					agent,
					connection,
					JSON.stringify({
						...emptyRules(),
						requireApproval: ["create_issue"],
					}),
				],
			);
			const actor = {
				userId: owner,
				scopeId: owner,
				sessionId: `session-${owner}`,
			};
			await backend.services.testTool(actor, {
				agentId: agent,
				connectionId: connection,
				name: "create_issue",
				arguments: {},
			});
			const runtime = observed.runtime!;
			const approvals = runtime.approvals!;
			const request = approvalRequest((await runtime.connections())[0], {
				name: "create_issue",
				arguments: { title: randomUUID() },
			});
			const pending = await approvals.begin(request, randomUUID());
			expect(pending.kind).toBe("pending");
			return {
				owner,
				other,
				agent,
				connection,
				actor,
				runtime,
				pending,
				token,
				approve: () =>
					backend.services.decideApproval(actor, {
						id: pending.id,
						decision: "approve",
					}),
				claim: (id = randomUUID()) => approvals.begin(request, id),
			};
		}

		it("requires live owner dashboard session, blocks bearer/foreign/expired/signed-out reviewers", async () => {
			const f = await fixture();
			await expect(
				host.services.approvalDetail(f.actor, f.pending.id),
			).resolves.toMatchObject({
				canDecide: true,
				destination: "https://tracker.example",
			});
			for (const bad of [
				{ userId: f.owner, scopeId: f.owner },
				{ ...f.actor, sessionId: `session-${f.other}` },
			])
				await expect(
					backend.services.decideApproval(bad, {
						id: f.pending.id,
						decision: "approve",
					}),
				).rejects.toMatchObject({ code: "UNAUTHORIZED" });
			expect(
				(
					await backend.handleRpc(
						new Request("http://localhost:4310/api/rpc/decideApproval", {
							method: "POST",
							headers: {
								authorization: `Bearer ${f.token}`,
								"content-type": "application/json",
								origin: "http://localhost:4310",
							},
							body: JSON.stringify({
								json: { id: f.pending.id, decision: "approve" },
							}),
						}),
					)
				).status,
			).toBe(401);
			const foreign = {
				userId: f.other,
				scopeId: f.other,
				sessionId: `session-${f.other}`,
			};
			await expect(
				host.services.approvalDetail(foreign, f.pending.id),
			).rejects.toMatchObject({ code: "NOT_FOUND" });

			// Signed out while waiting on row lock
			const holder = await backend.pool.connect();
			await holder.query("BEGIN");
			await holder.query(
				"select id from tool_approvals where id=$1 for update",
				[f.pending.id],
			);
			const decided = Promise.allSettled([f.approve()]);
			await new Promise((r) => setTimeout(r, 150));
			await backend.pool.query("delete from session where id=$1", [
				f.actor.sessionId,
			]);
			await holder.query("COMMIT");
			holder.release();
			expect((await decided)[0]).toMatchObject({
				status: "rejected",
				reason: { code: "UNAUTHORIZED" },
			});

			// Expired session
			const f2 = await fixture();
			await backend.pool.query(
				"update session set \"expiresAt\"=now()-interval '1 second' where id=$1",
				[f2.actor.sessionId],
			);
			await expect(f2.approve()).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
		});

		it.each(["credential", "rules", "suspended", "revoked"])(
			"invalidates approval at claim after %s change",
			async (change) => {
				const f = await fixture();
				await f.approve();
				if (change === "credential")
					await backend.pool.query(
						'update connections set "encryptedHeaders"=$2 where id=$1',
						[f.connection, box.encrypt({ Authorization: "Bearer rotated" })],
					);
				if (change === "rules")
					await backend.pool.query(
						'update grants set rules=$2 where "agentId"=$1',
						[f.agent, JSON.stringify({ ...emptyRules(), full: true })],
					);
				if (change === "suspended")
					await backend.pool.query(
						'insert into profiles("userId",suspended) values($1,true)',
						[f.owner],
					);
				if (change === "revoked")
					await backend.pool.query(
						'update authorizations set "revokedAt"=now() where "agentId"=$1',
						[f.agent],
					);
				await expect(f.claim()).resolves.toMatchObject({ kind: "pending" });
				expect(
					(
						await backend.pool.query(
							'select status,"encryptedRequest" from tool_approvals where id=$1',
							[f.pending.id],
						)
					).rows[0],
				).toEqual({ status: "invalidated", encryptedRequest: null });
			},
		);

		it("consumes claim on admit and invalidates when approval rule removed before admit", async () => {
			const f = await fixture(),
				opId = randomUUID();
			await f.approve();
			await expect(f.claim(opId)).resolves.toMatchObject({ kind: "permit" });
			await f.runtime.admit({
				id: opId,
				connectionId: f.connection,
				method: "tools/call",
				target: "create_issue",
				approval: { id: f.pending.id, operationId: opId },
			});
			expect(
				(
					await backend.pool.query(
						"select status from tool_approvals where id=$1",
						[f.pending.id],
					)
				).rows[0].status,
			).toBe("consumed");

			const g = await fixture(),
				nextId = randomUUID();
			await g.approve();
			await g.claim(nextId);
			await backend.pool.query(
				'update grants set rules=$2 where "agentId"=$1',
				[g.agent, JSON.stringify({ ...emptyRules(), full: true })],
			);
			await expect(
				g.runtime.admit({
					id: nextId,
					connectionId: g.connection,
					method: "tools/call",
					target: "create_issue",
					approval: { id: g.pending.id, operationId: nextId },
				}),
			).rejects.toThrow();
			expect(
				(
					await backend.pool.query(
						"select status from tool_approvals where id=$1",
						[g.pending.id],
					)
				).rows[0].status,
			).toBe("invalidated");
		});
	},
);
