import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAccountService } from "../apps/web/src/server/accounts";
import { createOperatorService } from "../apps/web/src/server/operator";
import { defaultOperatorSettings } from "../apps/web/src/server/operator-schema";
import {
	createTelemetryService,
	type TelemetryPayload,
} from "../apps/web/src/server/telemetry";
import type { Pool } from "../packages/database/src/sql";
import { createAccountTestDatabase } from "./account-database";

// Delivery is always injected; the address is never contacted.
const destination = "https://collector.invalid/api/telemetry";
const report = (users: TelemetryPayload["counts"]["users"]) => ({
	schemaVersion: 1,
	period: "day",
	counts: {
		users,
		connections: "0",
		agents: "0",
		operations: "0",
		errors: "0",
	},
});

let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
let pool: Pool;
let saveTelemetry: (enabled: boolean) => Promise<unknown>;
beforeEach(async () => {
	database = await createAccountTestDatabase({ privateNetworks: false });
	pool = database.pool;
	const id = randomUUID();
	const sessionId = randomUUID();
	await pool.query('insert into "user"(id,name,email) values($1,$1,$2)', [
		id,
		`${id}@test.invalid`,
	]);
	await pool.query('insert into profiles("userId",operator) values($1,true)', [
		id,
	]);
	await pool.query(
		'insert into session(id,token,"userId","expiresAt") values($1,$2,$3,now()+interval \'1 day\')',
		[sessionId, randomUUID(), id],
	);
	const operator = createOperatorService(pool, {
		accounts: createAccountService(pool),
		baseURL: "https://instance.invalid",
		revokeUserConnections: async () => {},
		embedded: false,
	});
	saveTelemetry = (telemetryEnabled) =>
		operator.saveSettings(
			{ userId: id, scopeId: id, sessionId },
			{ ...defaultOperatorSettings, telemetryEnabled },
		);
});
afterEach(async () => {
	await database?.close();
});

const queue = (daysAgo: number, payload: unknown) =>
	pool.query(
		"insert into telemetry_outbox(day,payload) values(to_char(clock_timestamp()-$1::integer*interval '1 day','YYYY-MM-DD'),$2)",
		[daysAgo, payload],
	);
const rows = async (table: string) =>
	(await pool.query(`select * from ${table}`)).rows;
const delivery = () =>
	vi.fn(async (_destination: string, _payload: TelemetryPayload) => {});
/** The pool, running `before` once, just ahead of the first claim. */
function beforeClaim(before: () => Promise<unknown>): Pool {
	let ran = false;
	return {
		...pool,
		async query(sql: string, params?: unknown[]) {
			if (!ran && sql.includes('set "claimToken"=$1')) {
				ran = true;
				await before();
			}
			return pool.query(sql, params);
		},
	} as Pool;
}

it("delivers one daily report without saved settings", async () => {
	const deliver = delivery();
	const telemetry = createTelemetryService(pool, { destination, deliver });
	await telemetry.tick();
	await telemetry.tick();
	expect(deliver.mock.calls).toEqual([[destination, report("1-9")]]);
	expect(await rows("telemetry_outbox")).toEqual([]);
	expect(await rows("telemetry_daily")).toHaveLength(1);
	expect(await rows("instance_settings")).toEqual([]);
});

it("queues and delivers nothing while telemetry is off", async () => {
	await saveTelemetry(false);
	const deliver = delivery();
	const telemetry = createTelemetryService(pool, { destination, deliver });
	await telemetry.tick();
	expect(await rows("telemetry_daily")).toEqual([]);
	expect(await rows("telemetry_outbox")).toEqual([]);
	expect(deliver).not.toHaveBeenCalled();

	await saveTelemetry(true);
	await telemetry.tick();
	expect(deliver).toHaveBeenCalledTimes(1);
});

it.each([undefined, "", " "])(
	"queues and delivers nothing with the address set to %j",
	async (unset) => {
		const deliver = delivery();
		const telemetry = createTelemetryService(pool, {
			destination: unset,
			deliver,
		});
		expect(telemetry.configured).toBe(false);
		await telemetry.tick();
		expect(await rows("telemetry_daily")).toEqual([]);
		expect(await rows("telemetry_outbox")).toEqual([]);
		// A report queued while an address was set stays unsent.
		await queue(1, report("0"));
		await telemetry.tick();
		expect(await rows("telemetry_outbox")).toHaveLength(1);
		expect(deliver).not.toHaveBeenCalled();
	},
);

it("sends reports queued before an upgrade oldest first and drops those older than seven days", async () => {
	await queue(9, report("10000+"));
	await queue(8, report("1000-9999"));
	await queue(6, report("10-99"));
	await queue(1, report("100-999"));
	const deliver = delivery();
	const telemetry = createTelemetryService(pool, { destination, deliver });
	for (let run = 0; run < 5; run++) await telemetry.tick();
	expect(deliver.mock.calls.map(([, sent]) => sent.counts.users)).toEqual([
		"10-99",
		"100-999",
		"1-9",
	]);
	expect(await rows("telemetry_outbox")).toEqual([]);
});

it("stops a claim when an opt-out commits after the report is queued", async () => {
	const deliver = delivery();
	let queued: unknown[] = [];
	const interrupted = beforeClaim(async () => {
		queued = await rows("telemetry_outbox");
		await saveTelemetry(false);
	});
	await createTelemetryService(interrupted, { destination, deliver }).tick();
	expect(queued).toHaveLength(1);
	expect(deliver).not.toHaveBeenCalled();
	expect(await rows("telemetry_outbox")).toEqual([]);
});

it("checks the saved opt-out in the claim itself", async () => {
	const deliver = delivery();
	const interrupted = beforeClaim(async () => {
		await saveTelemetry(false);
		await queue(1, report("0"));
	});
	await createTelemetryService(interrupted, { destination, deliver }).tick();
	expect(deliver).not.toHaveBeenCalled();
	expect(await rows("telemetry_outbox")).toMatchObject([{ claimToken: null }]);
	// The next run clears what an opt-out left behind.
	await createTelemetryService(pool, { destination, deliver }).tick();
	expect(await rows("telemetry_outbox")).toEqual([]);
	expect(deliver).not.toHaveBeenCalled();
});

it("does not retry a delivery that was in flight during an opt-out", async () => {
	const deliver = vi.fn(async () => {
		await saveTelemetry(false);
		throw new Error("unreachable");
	});
	const telemetry = createTelemetryService(pool, { destination, deliver });
	await telemetry.tick();
	expect(await rows("telemetry_outbox")).toEqual([]);
	await telemetry.tick();
	expect(deliver).toHaveBeenCalledTimes(1);
});

it("leaves nothing to send when opt-out and delivery run at once", async () => {
	const deliver = delivery();
	const telemetry = createTelemetryService(pool, { destination, deliver });
	await Promise.all([telemetry.tick(), saveTelemetry(false), telemetry.tick()]);
	expect(await rows("telemetry_outbox")).toEqual([]);
	const sent = deliver.mock.calls.length;
	expect(sent).toBeLessThanOrEqual(1);
	await telemetry.tick();
	expect(deliver).toHaveBeenCalledTimes(sent);
});

// Needs a second connection, which embedded PGlite does not have.
it.skipIf(!process.env.TEST_DATABASE_URL)(
	"claims nothing while an opt-out is waiting to commit",
	async () => {
		const deliver = delivery();
		const optOut = await pool.connect();
		try {
			const interrupted = beforeClaim(async () => {
				await optOut.query("begin isolation level serializable");
				await optOut.query(
					"insert into instance_settings(id,\"telemetryEnabled\") values('instance',false)",
				);
				const { rowCount } = await optOut.query("delete from telemetry_outbox");
				expect(rowCount).toBe(1);
			});
			await createTelemetryService(interrupted, {
				destination,
				deliver,
			}).tick();
			expect(deliver).not.toHaveBeenCalled();
			await optOut.query("commit");
		} finally {
			optOut.release();
		}
		expect(await rows("telemetry_outbox")).toEqual([]);
	},
);
