import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInstanceDebug } from "../apps/web/src/server/debug";
import type { DebugSelection } from "../packages/api/src/contract";
import { secretBox } from "../packages/auth/src/index";
import { createAccountTestDatabase } from "./account-database";
import { defined } from "./assertions";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"PostgreSQL encrypted capture lifecycle",
	() => {
		let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
		let debug: ReturnType<typeof createInstanceDebug>;
		const owner = randomUUID(),
			other = randomUUID(),
			operator = randomUUID(),
			agent = randomUUID(),
			connection = randomUUID();
		const actor = { userId: owner, scopeId: owner };
		const selection: DebugSelection = {
			agentIds: [agent],
			connectionIds: [connection],
		};
		let active = true;
		const box = secretBox("b".repeat(64));
		const op = () => ({
			id: randomUUID(),
			connectionId: connection,
			method: "tools/call",
			target: "fixture",
		});
		const count = async () =>
			(await database.pool.query("select count(*) as n from debug_payloads"))
				.rows[0].n;

		beforeAll(async () => {
			database = await createAccountTestDatabase();
			for (const id of [owner, other, operator])
				await database.pool.query(
					'insert into "user"(id,name,email) values($1,$1,$2)',
					[id, `${id}@test.invalid`],
				);
			debug = createInstanceDebug({
				pool: database.pool,
				box,
				active: async (uid) => {
					if (!active && uid === owner) throw new Error("inactive");
				},
				ownAgent: async (who, id) => {
					if (who.userId !== owner || id !== agent)
						throw new Error("ownership");
				},
				ownConnection: async (who, id) => {
					if (who.userId !== owner || id !== connection)
						throw new Error("ownership");
				},
			});
		});
		afterAll(async () => {
			await database.close();
		});

		it("enforces ownership, encrypts/redacts/deduplicates captures, and isolates other users & operators", async () => {
			expect(
				await debug.hook(actor, agent, async () => {})(op()),
			).toBeUndefined();
			await expect(
				debug.start(actor, { ...selection, agentIds: ["foreign"] }),
			).rejects.toThrow("ownership");
			await expect(
				debug.start(actor, { ...selection, connectionIds: ["foreign"] }),
			).rejects.toThrow("ownership");

			const session = await debug.start(actor, selection);
			expect((await debug.status(actor)).sessions[0].id).toBe(session.id);
			expect(
				await debug.hook(actor, "other-agent", async () => {})(op()),
			).toBeUndefined();

			const o = op();
			const save = defined(await debug.hook(actor, agent, async () => {})(o));
			await save({
				arguments: {
					message: "private-content",
					headers: { Authorization: "secret" },
				},
				result: { text: "res", access_token: "oauth-secret" },
			});
			await save({ arguments: { message: "duplicate" }, result: {} });
			const stored = (
				await database.pool.query("select * from debug_payloads where id=$1", [
					o.id,
				])
			).rows[0];
			expect(stored.encryptedPayload).not.toContain("private-content");
			expect(stored.encryptedPayload).not.toContain("oauth-secret");
			expect(await count()).toBe(1);
			expect((await debug.payload(actor, o.id)).arguments).toMatchObject({
				message: "private-content",
				headers: "[redacted]",
			});
			await expect(
				debug.payload({ userId: other, scopeId: other }, o.id),
			).rejects.toThrow();
			await expect(
				debug.payload({ userId: operator, scopeId: owner }, o.id),
			).rejects.toThrow();
			await expect(
				debug.start({ userId: operator, scopeId: owner }, selection),
			).rejects.toThrow();
		});

		it("handles stop/extend/expiry, rechecks live authority, cleans up at retention, and caps at 1,000 payloads", async () => {
			const { id } = await debug.start(actor, selection);
			const save = defined(
				await debug.hook(actor, agent, async () => {})(op()),
			);
			await debug.stop(actor, id);
			await expect(save({ arguments: {}, result: {} })).rejects.toThrow();
			await expect(debug.extend(actor, id)).rejects.toThrow();

			const s2 = await debug.start(actor, selection);
			await database.pool.query(
				"update debug_sessions set \"stopsAt\"=now()+interval '2 minutes' where id=$1",
				[s2.id],
			);
			await debug.extend(actor, s2.id);
			expect(
				Date.parse((await debug.status(actor)).sessions[0].stopsAt) -
					Date.now(),
			).toBeGreaterThan(3590000);
			await database.pool.query(
				"update debug_sessions set \"stopsAt\"=now()-interval '1 second' where id=$1",
				[s2.id],
			);
			expect(
				await debug.hook(actor, agent, async () => {})(op()),
			).toBeUndefined();

			// Live authority recheck before storage
			await debug.start(actor, selection);
			let ok = true;
			const s3 = defined(
				await debug.hook(actor, agent, async () => {
					if (!ok) throw new Error("revoked");
				})(op()),
			);
			ok = false;
			await expect(s3({ arguments: {}, result: {} })).rejects.toThrow(
				"revoked",
			);
			const s4 = defined(await debug.hook(actor, agent, async () => {})(op()));
			active = false;
			await expect(s4({ arguments: {}, result: {} })).rejects.toThrow(
				"inactive",
			);
			active = true;

			// Retention cleanup
			await database.pool.query(
				"update debug_payloads set \"expiresAt\"=now()-interval '1 second'",
			);
			await database.pool.query(
				"insert into activity(id,\"ownerId\",agent,connection,method,outcome,\"durationMs\",\"createdAt\") values($1,$2,'f','f','tools/call','forwarded',1,now()-interval '3 days'),($3,$2,'f','f','tools/call','forwarded',1,now())",
				[randomUUID(), owner, randomUUID()],
			);
			await database.pool.query(
				'insert into instance_settings(id,"activityRetentionDays","payloadRetentionHours") values(\'instance\',2,1) on conflict(id) do update set "activityRetentionDays"=2,"payloadRetentionHours"=1',
			);
			await debug.cleanup();
			expect(await count()).toBe(0);
			expect(
				(await database.pool.query("select * from activity")).rowCount,
			).toBe(1);

			// 1,000 payload session cap
			const capped = await debug.start(actor, selection);
			await database.pool.query(
				'with recursive fx(n) as (select 1 union all select n+1 from fx where n<1000) insert into debug_payloads(id,"scopeId","sessionId","agentId","connectionId","encryptedPayload","expiresAt") select $1||n,$2,$3,$4,$5,$6,now()+interval \'1 hour\' from fx',
				[
					randomUUID(),
					owner,
					capped.id,
					agent,
					connection,
					box.encrypt({ arguments: {}, result: {}, truncated: false }),
				],
			);
			const over = op();
			await defined(await debug.hook(actor, agent, async () => {})(over))({
				arguments: { text: "over" },
				result: {},
			});
			expect(
				(
					await database.pool.query(
						'select count(*) as n from debug_payloads where "sessionId"=$1',
						[capped.id],
					)
				).rows[0].n,
			).toBe(1000);
			expect(
				(
					await database.pool.query(
						"select id from debug_payloads where id=$1",
						[over.id],
					)
				).rowCount,
			).toBe(0);
		});
	},
);
