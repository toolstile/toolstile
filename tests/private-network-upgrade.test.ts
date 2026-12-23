import { randomUUID } from "node:crypto";
import {
	cpSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAccountService } from "../apps/web/src/server/accounts";
import { createInstanceDestinationPolicy } from "../apps/web/src/server/network";
import { createOperatorService } from "../apps/web/src/server/operator";
import { defaultOperatorSettings } from "../apps/web/src/server/operator-schema";
import { createTelemetryService } from "../apps/web/src/server/telemetry";
import { migrateDatabase } from "../packages/database/src/index";
import { createAccountTestDatabase } from "./account-database";

const migrations = "apps/web/postgres-migrations";
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

/** The migrations up to and including `last`: 5 is release 0.4.0, 7 the first builds that
 * refused private networks by default. */
function migrationsThrough(last: number) {
	const folder = mkdtempSync(join(tmpdir(), "toolstile-upgrade-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	cpSync(migrations, folder, { recursive: true });
	const file = join(folder, "meta", "_journal.json");
	const journal = JSON.parse(readFileSync(file, "utf8"));
	journal.entries = journal.entries.filter(
		(entry: { idx: number }) => entry.idx <= last,
	);
	writeFileSync(file, JSON.stringify(journal));
	return folder;
}

async function instance(last?: number) {
	const database = await createAccountTestDatabase({
		privateNetworks: false,
		migrationsFolder: last === undefined ? migrations : migrationsThrough(last),
	});
	cleanup.push(() => database.close());
	const { pool } = database;
	return {
		pool,
		upgrade: (through?: number) =>
			migrateDatabase(database.db, {
				migrationsFolder:
					through === undefined ? migrations : migrationsThrough(through),
			}),
		async operator() {
			const id = randomUUID();
			const sessionId = randomUUID();
			await pool.query('insert into "user"(id,name,email) values($1,$1,$2)', [
				id,
				`${id}@test.invalid`,
			]);
			await pool.query(
				'insert into profiles("userId",operator) values($1,true)',
				[id],
			);
			await pool.query(
				'insert into session(id,token,"userId","expiresAt") values($1,$2,$3,now()+interval \'1 day\')',
				[sessionId, randomUUID(), id],
			);
			return { userId: id, scopeId: id, sessionId };
		},
		save: (allowed: boolean) =>
			pool.query(
				`insert into instance_settings(id,"allowPrivateNetwork") values('instance',$1)`,
				[allowed],
			),
		/** What the gateway enforces and the instance settings page shows. */
		async effective(
			actor: { userId: string; scopeId: string; sessionId: string },
			embedded = false,
		) {
			const policy = createInstanceDestinationPolicy(pool, { embedded });
			const service = createOperatorService(pool, {
				accounts: createAccountService(pool),
				baseURL: "https://instance.invalid",
				revokeUserConnections: async () => {},
				embedded,
			});
			await expect(
				policy.validateDestination(new URL("http://169.254.169.254/")),
			).rejects.toThrow();
			const reached = await policy
				.validateDestination(new URL("http://10.0.0.1/mcp"))
				.then(
					() => true,
					() => false,
				);
			const settings = await service.settings(actor);
			expect(settings).toEqual({
				...defaultOperatorSettings,
				allowPrivateNetwork: reached,
			});
			return reached;
		},
	};
}

describe("private networks after an upgrade", { timeout: 60_000 }, () => {
	it("stay on for a 0.4.0 instance in use, whichever process migrates first, until saved off", async () => {
		const server = await instance(5);
		const operator = await server.operator();
		await Promise.all([server.upgrade(), server.upgrade(), server.upgrade()]);
		expect(await server.effective(operator)).toBe(true);
		expect(await server.effective(operator, true)).toBe(true);
		const journal = 'select id,hash,"appliedAt" from __toolstile_migrations';
		const before = (await server.pool.query(journal)).rows;
		await server.upgrade();
		expect((await server.pool.query(journal)).rows).toEqual(before);
		expect(
			(await server.pool.query("select * from instance_defaults")).rows,
		).toEqual([{ id: "instance", allowPrivateNetwork: true }]);

		await server.save(false);
		expect(await server.effective(operator)).toBe(false);
		await server.upgrade();
		expect(await server.effective(operator)).toBe(false);
	});

	it("come back for a 0.4.0 instance in use that already ran a build refusing them", async () => {
		const server = await instance(5);
		const operator = await server.operator();
		await server.upgrade(7);
		await server.upgrade();
		expect(await server.effective(operator)).toBe(true);
	});

	it("does not start telemetry delivery, which needs saved settings", async () => {
		const server = await instance(5);
		await server.operator();
		await server.upgrade();
		const deliver = vi.fn(async () => {});
		await createTelemetryService(server.pool, {
			destination: "https://collector.invalid/",
			deliver,
		}).tick();
		expect(deliver).not.toHaveBeenCalled();
		expect(
			(await server.pool.query("select id from instance_settings")).rows,
		).toEqual([]);
	});

	it.each([true, false])("keep a saved value of %s", async (allowed) => {
		const server = await instance(5);
		const operator = await server.operator();
		await server.save(allowed);
		await server.upgrade();
		expect(await server.effective(operator)).toBe(allowed);
	});

	it.each([
		["a new instance", undefined],
		["a 0.4.0 instance nobody registered on", 5],
		["an instance first installed with private networks refused", 7],
	])("stay off for %s", async (_name, last) => {
		const server = await instance(last);
		// Only the last case registers before this upgrade.
		const early = last === 7 ? await server.operator() : undefined;
		await server.upgrade();
		const operator = early ?? (await server.operator());
		await server.upgrade();
		expect(await server.effective(operator)).toBe(false);
		// Local mode allows them without saved settings.
		expect(await server.effective(operator, true)).toBe(true);
	});
});
