import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultOperatorSettings } from "../apps/web/src/server/operator-schema";
import type { Actor } from "../packages/api/src/contract";
import { transaction } from "../packages/database/src/transaction";
import { emptyRules } from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./account-database";
import { defined } from "./assertions";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"single-executor security transactions on PostgreSQL",
	() => {
		let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
		let backend: typeof import("../apps/web/src/server/runtime");
		let actor: Actor, agentId: string, connectionId: string;

		async function person(operator = false) {
			const userId = randomUUID(),
				sessionId = randomUUID();
			await backend.pool.query(
				'insert into "user"(id,name,email)values($1,$1,$2)',
				[userId, `${userId}@test.invalid`],
			);
			await backend.pool.query(
				'insert into profiles("userId",operator)values($1,$2)',
				[userId, operator],
			);
			await backend.pool.query(
				'insert into session(id,token,"userId","expiresAt")values($1,$1,$2,now()+interval \'1 hour\')',
				[sessionId, userId],
			);
			return { userId, scopeId: userId, sessionId };
		}
		async function seedAgent(owner: Actor) {
			const deviceId = randomUUID(),
				id = randomUUID();
			await backend.pool.query(
				"insert into devices(id,\"ownerId\",label)values($1,$2,'Fixture')",
				[deviceId, owner.userId],
			);
			await backend.pool.query(
				'insert into agents(id,"ownerId","deviceId",label)values($1,$2,$3,\'Fixture\')',
				[id, owner.userId, deviceId],
			);
			await backend.pool.query(
				'insert into authorizations(id,"agentId","tokenHash")values($1,$2,$3)',
				[randomUUID(), id, randomUUID()],
			);
			return id;
		}

		beforeAll(async () => {
			storage = await createAccountTestDatabase();
			vi.stubEnv("DATABASE_URL", storage.url);
			vi.stubEnv("TOOLSTILE_TELEMETRY_URL", "");
			backend = await import("../apps/web/src/server/runtime");
			actor = await person(true);
			agentId = await seedAgent(actor);
			connectionId = randomUUID();
			await backend.pool.query(
				"insert into connections(id,\"ownerId\",label,url,\"encryptedHeaders\")values($1,$2,'Fixture','http://127.0.0.1:1/mcp','unused')",
				[connectionId, actor.userId],
			);
			await backend.pool.query(
				'insert into grants(id,"agentId","connectionId",rules)values($1,$2,$3,$4)',
				[randomUUID(), agentId, connectionId, { ...emptyRules(), full: true }],
			);
		});
		afterAll(async () => {
			await backend?.pool.end();
			await storage?.close();
			vi.unstubAllEnvs();
		});

		it.each([1, 2])(
			"runs concurrent debug & operator transactions cleanly with pool max %i",
			async (max) => {
				const n = Math.max(4, max * 2),
					selection = { agentIds: [agentId], connectionIds: [connectionId] };
				await Promise.all(
					Array.from({ length: n }, () =>
						backend.debug.start(actor, selection),
					),
				);
				const cur = defined(
					(await backend.debug.status(actor)).sessions.find(
						(s) => !s.stoppedAt,
					),
				);
				await Promise.all(
					Array.from({ length: n }, () => backend.debug.extend(actor, cur.id)),
				);
				const saves = await Promise.all(
					Array.from({ length: n }, () =>
						backend.debug.hook(actor, agentId, (ex, op) =>
							backend.debug.checkAgent(actor, agentId, ex, op),
						)({
							id: randomUUID(),
							connectionId,
							method: "tools/call",
							target: "read",
						}),
					),
				);
				await Promise.all(
					saves.map((s) =>
						defined(s)({ arguments: { text: "p" }, result: { ok: true } }),
					),
				);
				expect(
					(
						await backend.pool.query(
							'select count(*) as n from debug_payloads where "sessionId"=$1',
							[cur.id],
						)
					).rows[0].n,
				).toBe(n);

				const target = await person();
				await Promise.all([
					backend.operatorService.suspend(actor, target.userId, true),
					// The suite's other files reach loopback fixtures through this server.
					backend.operatorService.saveSettings(actor, {
						...defaultOperatorSettings,
						allowPrivateNetwork: true,
					}),
					backend.operatorService.invite(actor, {}),
				]);
				await backend.operatorService.deleteUser(actor, target.userId);
				expect(
					(
						await backend.pool.query(
							'select "deletedAt" from profiles where "userId"=$1',
							[target.userId],
						)
					).rows[0].deletedAt,
				).not.toBeNull();
			},
			15000,
		);

		it("commits self-deletion, protects last operator, and rolls back caller-owned revocation atomically", async () => {
			const target = await person();
			expect(
				(await backend.services.deleteAccount(target)).purgeAfter,
			).toBeTypeOf("string");
			expect(
				(
					await backend.pool.query('select id from session where "userId"=$1', [
						target.userId,
					])
				).rowCount,
			).toBe(0);
			await expect(backend.services.deleteAccount(actor)).rejects.toThrow(
				"last active operator",
			);

			const t2 = await person(),
				ag = await seedAgent(t2);
			await expect(
				transaction(backend.pool, async (tx) => {
					await backend.accounts.suspend(t2.userId, actor.userId, true, tx);
					throw new Error("fixture refusal");
				}),
			).rejects.toThrow("fixture refusal");
			expect(
				(
					await backend.pool.query(
						'select suspended,"deletedAt" from profiles where "userId"=$1',
						[t2.userId],
					)
				).rows[0],
			).toMatchObject({ suspended: false, deletedAt: null });
			expect(
				(
					await backend.pool.query(
						'select "revokedAt" from authorizations where "agentId"=$1',
						[ag],
					)
				).rows[0].revokedAt,
			).toBeNull();
			expect(
				(
					await backend.pool.query(
						'select id from account_audit where "subjectId"=$1',
						[t2.userId],
					)
				).rowCount,
			).toBe(0);
		});
	},
);
