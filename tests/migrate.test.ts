import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../packages/database/src/index";
import { migrateDatabaseWithLock } from "../packages/database/src/migrate";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

function folder(files: string[]) {
	const root = mkdtempSync(join(tmpdir(), "toolstile-migrate-"));
	cleanup.push(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "meta"));
	const entries = files.map((sql, idx) => {
		const tag = `000${idx}_fixture`;
		writeFileSync(join(root, `${tag}.sql`), sql);
		return { idx, version: "7", when: 1_000 + idx, tag, breakpoints: true };
	});
	writeFileSync(
		join(root, "meta", "_journal.json"),
		JSON.stringify({ version: "7", dialect: "postgresql", entries }),
	);
	return { migrationsFolder: root };
}

const engines: [string, () => Promise<string>][] = [
	[
		"PGlite",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "toolstile-migrate-db-"));
			cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
			return join(dir, "pglite");
		},
	],
];
const serverUrl = process.env.TEST_DATABASE_URL;
if (serverUrl?.startsWith("postgres"))
	engines.push([
		"PostgreSQL",
		async () => {
			const name = `migrate_${randomUUID().replaceAll("-", "")}`;
			const admin = new pg.Pool({ connectionString: serverUrl });
			await admin.query(`CREATE DATABASE "${name}"`);
			cleanup.push(async () => {
				await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
				await admin.end();
			});
			const url = new URL(serverUrl);
			url.pathname = `/${name}`;
			return url.href;
		},
	]);

const ordinary = `CREATE TABLE items(id integer PRIMARY KEY, code integer NOT NULL);\n--> statement-breakpoint\nINSERT INTO items VALUES (1, 1), (2, 2);`;
const concurrent = `-- migrate:concurrent-index\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "items_code" ON "items" USING btree ("code");--> statement-breakpoint\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "items_partial" ON "items" ("id") WHERE "code" > 1;`;

describe.each(engines)(
	"migrations on %s",
	{ timeout: 30_000 },
	(_engine, location) => {
		async function open() {
			const { pool } = openDatabase(await location());
			cleanup.push(() => pool.end());
			return pool;
		}
		const validity = async (pool: Awaited<ReturnType<typeof open>>) =>
			(
				await pool.query<{ name: string; valid: boolean }>(
					`SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname IN ('items_code','items_partial') ORDER BY 1`,
				)
			).rows;
		const journal = async (pool: Awaited<ReturnType<typeof open>>) =>
			(
				await pool.query<{ id: number }>(
					"SELECT id FROM __toolstile_migrations ORDER BY id",
				)
			).rows.map((r) => Number(r.id));

		it("builds concurrent indexes idempotently, recovers INVALID indexes, and keeps ordinary migrations atomic", async () => {
			const pool = await open();
			const cfg = folder([ordinary, concurrent]);
			await migrateDatabaseWithLock(pool, cfg);
			await migrateDatabaseWithLock(pool, cfg);
			expect(await validity(pool)).toEqual([
				{ name: "items_code", valid: true },
				{ name: "items_partial", valid: true },
			]);
			expect(await journal(pool)).toEqual([1000, 1001]);

			const p2 = await open();
			await migrateDatabaseWithLock(p2, folder([ordinary]));
			await p2.query("INSERT INTO items VALUES (3, 1)");
			await expect(
				p2.query(
					'CREATE UNIQUE INDEX CONCURRENTLY "items_code" ON items(code)',
				),
			).rejects.toThrow();
			expect(await validity(p2)).toEqual([
				{ name: "items_code", valid: false },
			]);
			await expect(
				migrateDatabaseWithLock(p2, folder([ordinary, concurrent])),
			).rejects.toThrow();
			await p2.query("DELETE FROM items WHERE id=3");
			await migrateDatabaseWithLock(p2, folder([ordinary, concurrent]));
			expect(await validity(p2)).toEqual([
				{ name: "items_code", valid: true },
				{ name: "items_partial", valid: true },
			]);

			const p3 = await open();
			await expect(
				migrateDatabaseWithLock(
					p3,
					folder([
						ordinary,
						"CREATE TABLE partial(id integer);\n--> statement-breakpoint\nSELECT 1/0;",
					]),
				),
			).rejects.toThrow();
			expect(
				(await p3.query("SELECT to_regclass('items') AS t")).rows[0].t,
			).toBeNull();
			await expect(
				migrateDatabaseWithLock(
					p3,
					folder([`-- migrate:concurrent-index\nDROP TABLE "items";`]),
				),
			).rejects.toThrow("may only create quoted indexes concurrently");
		});

		it.each([
			["valid", false],
			["invalid", true],
		])(
			"refuses %s same-named index on another table without dropping it",
			async (_s, invalid) => {
				const pool = await open();
				await migrateDatabaseWithLock(pool, folder([ordinary]));
				await pool.query("CREATE TABLE other(id integer, code integer)");
				if (invalid) {
					await pool.query("INSERT INTO other VALUES (1, 1), (2, 1)");
					await expect(
						pool.query(
							'CREATE UNIQUE INDEX CONCURRENTLY "items_code" ON other(code)',
						),
					).rejects.toThrow();
				} else await pool.query('CREATE INDEX "items_code" ON other(code)');
				await expect(
					migrateDatabaseWithLock(pool, folder([ordinary, concurrent])),
				).rejects.toThrow('is not an index on "public"."items"');
				expect(await journal(pool)).toEqual([1000]);
			},
		);

		it("bounds lock waits only inside the migration's own transaction", async () => {
			const pool = await open();
			await migrateDatabaseWithLock(
				pool,
				folder([
					ordinary,
					"CREATE TABLE waits AS SELECT current_setting('lock_timeout') AS value;",
				]),
				{ lockTimeoutMs: 1500 },
			);
			expect((await pool.query("SELECT value FROM waits")).rows).toEqual([
				{ value: "1500ms" },
			]);
			expect((await pool.query("SHOW lock_timeout")).rows).toEqual([
				{ lock_timeout: "0" },
			]);
		});
	},
);

// Embedded storage has one connection, so nothing else can hold a lock there.
describe.skipIf(engines.length < 2)(
	"ordinary migrations waiting for a table lock",
	{ timeout: 30_000 },
	() => {
		/** `items` read by an open transaction, and a pending migration that must lock it. */
		async function busyTable() {
			const { pool } = openDatabase(await engines[1][1]());
			cleanup.push(() => pool.end());
			await migrateDatabaseWithLock(pool, folder([ordinary]));
			const reader = await pool.connect();
			cleanup.push(() => reader.release());
			await reader.query("BEGIN");
			await reader.query("SELECT * FROM items");
			const pending = folder([
				ordinary,
				"CREATE TABLE extra(id integer);",
				"ALTER TABLE items ADD COLUMN note text;",
			]);
			const state = async () =>
				(
					await pool.query<{ extra: boolean; note: boolean; ids: number[] }>(
						`SELECT to_regclass('extra') IS NOT NULL AS extra,
						 EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='items' AND column_name='note') AS note,
						 (SELECT json_agg(id::integer ORDER BY id) FROM __toolstile_migrations) AS ids`,
					)
				).rows[0];
			return { pool, reader, pending, state };
		}

		it("applies once the lock is released", async () => {
			const { pool, reader, pending, state } = await busyTable();
			// Free the table only after an attempt has given up, so the retry does the work.
			let rollbacks = 0;
			const watched = {
				async connect() {
					const client = await pool.connect();
					return {
						release: client.release,
						async query<T>(sql: string, params?: unknown[]) {
							const result = await client.query<T>(sql, params);
							if (sql === "ROLLBACK" && ++rollbacks === 1)
								await reader.query("COMMIT");
							return result;
						},
					};
				},
			};
			await migrateDatabaseWithLock(watched, pending, {
				lockTimeoutMs: 200,
				attempts: 3,
			});
			expect(rollbacks).toBe(1);
			expect(await state()).toEqual({
				extra: true,
				note: true,
				ids: [1000, 1001, 1002],
			});
		});

		it("fails clearly and leaves nothing applied while the lock is held", async () => {
			const { pool, reader, pending, state } = await busyTable();
			await expect(
				migrateDatabaseWithLock(pool, pending, {
					lockTimeoutMs: 200,
					attempts: 2,
				}),
			).rejects.toThrow("could not lock a table that is in use (2 attempts)");
			// The table is usable again and nothing was kept, not even the first migration.
			expect(await state()).toEqual({ extra: false, note: false, ids: [1000] });
			await reader.query("COMMIT");
			await migrateDatabaseWithLock(pool, pending);
			expect(await state()).toEqual({
				extra: true,
				note: true,
				ids: [1000, 1001, 1002],
			});
		});
	},
);
