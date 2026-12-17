import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { liveSession } from "../packages/auth/src/session-check";
import { openDatabase } from "../packages/database/src/index";
import {
	advisoryLock,
	ConcurrentChange,
	FenceChanged,
	transaction,
} from "../packages/database/src/transaction";

function fakePool(
	opts: {
		failRollback?: boolean;
		fail?: string[];
		pooled?: boolean;
		failFence?: boolean;
	} = {},
) {
	const queries: string[] = [];
	const released: (Error | boolean | undefined)[] = [];
	const failures = [...(opts.fail ?? [])];
	return {
		queries,
		released,
		async connect() {
			return {
				async query(text: string, values?: unknown[]) {
					queries.push(text);
					if (text.includes("pg_locks"))
						return {
							rows: [
								{
									held: opts.pooled
										? 0
										: JSON.parse(String(values?.[0])).length,
								},
							],
						};
					if (
						opts.failFence &&
						text.startsWith("SELECT pg_advisory_lock(") &&
						values?.[0] === "workspace:b"
					)
						throw new Error("second fence failed");
					if (opts.failFence && text === "SELECT pg_advisory_unlock_all()")
						throw new Error("release failed");
					if (opts.failRollback && text === "ROLLBACK")
						throw new Error("connection lost");
					if (text === "COMMIT" && failures.length)
						throw Object.assign(new Error("conflict"), {
							code: failures.shift(),
						});
					return {};
				},
				release(error?: Error | boolean) {
					released.push(error);
				},
			};
		},
	};
}

describe("transaction and fences", () => {
	it("commits, rolls back, destroys broken connections and retries serialization/deadlock errors", async () => {
		const p1 = fakePool();
		await expect(transaction(p1, async () => "done")).resolves.toBe("done");
		expect(p1.queries).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			"COMMIT",
		]);

		const p2 = fakePool({ failRollback: true });
		await expect(
			transaction(p2, async () => {
				throw new Error("work failed");
			}),
		).rejects.toThrow("work failed");
		expect((p2.released[0] as Error).message).toBe("connection lost");

		const p3 = fakePool({ fail: ["40001", "40P01"] });
		let runs = 0;
		await transaction(p3, async () => runs++, { retries: 2 });
		expect(runs).toBe(3);

		await expect(
			transaction(
				fakePool({ fail: ["40001", "40001"] }),
				async () => undefined,
				{ retries: 1 },
			),
		).rejects.toBeInstanceOf(ConcurrentChange);
		await expect(
			transaction(fakePool({ fail: ["23505"] }), async () => undefined, {
				retries: 4,
			}),
		).rejects.toMatchObject({ code: "23505" });
		await expect(
			transaction(fakePool({ fail: ["40001"] }), async () => undefined, {
				isolation: "read committed",
			}),
		).rejects.toBeInstanceOf(ConcurrentChange);
		await expect(
			transaction(p1, async () => undefined, { retries: 17 }),
		).rejects.toThrow("Invalid transaction retry bound");
	});

	it("orders fences, verifies session affinity, rejects out-of-order and retries FenceChanged", async () => {
		const p1 = fakePool();
		await transaction(p1, async () => undefined, {
			fences: [
				{ rank: 2, key: "workspace:b" },
				{ rank: 1, key: "user:a", shared: true },
				{ rank: 2, key: "workspace:a" },
			],
		});
		expect(p1.queries).toEqual([
			"SELECT pg_advisory_lock_shared(hashtextextended($1, 0))",
			"SELECT pg_advisory_lock(hashtextextended($1, 0))",
			"SELECT pg_advisory_lock(hashtextextended($1, 0))",
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			expect.stringContaining("pg_locks"),
			"COMMIT",
			"SELECT pg_advisory_unlock_all()",
		]);

		await expect(
			transaction(fakePool({ pooled: true }), async () => "ran", {
				fences: [{ rank: 1, key: "user:a" }],
			}),
		).rejects.toThrow("session-affine");
		await expect(
			transaction(fakePool(), async () => undefined, {
				fences: async (s) => {
					await s.hold({ rank: 2, key: "w" });
					await s.hold({ rank: 1, key: "u" });
				},
			}),
		).rejects.toThrow("out of order");

		let runs = 0;
		await transaction(
			fakePool(),
			async () => {
				if (++runs === 1) throw new FenceChanged();
			},
			{ fences: [{ rank: 1, key: "u" }] },
		);
		expect(runs).toBe(2);

		const pFail = fakePool({ failFence: true });
		await expect(
			transaction(pFail, async () => undefined, {
				fences: [
					{ rank: 2, key: "workspace:a" },
					{ rank: 2, key: "workspace:b" },
				],
			}),
		).rejects.toThrow("second fence failed");
		expect((pFail.released[0] as Error).message).toBe("release failed");
	});

	it("supports fences, joins pool queries, rejects nested tx and isolates two PGlite databases", async () => {
		const a = openDatabase(":memory:"),
			b = openDatabase(":memory:");
		try {
			await a.pool.query("create table items(id text primary key)");
			await b.pool.query("create table items(id text primary key)");
			await transaction(
				a.pool,
				async (tx) => {
					await tx.query("insert into items values('fenced')");
				},
				{ fences: [{ rank: 1, key: "u" }] },
			);
			expect((await a.pool.query("select id from items")).rows).toEqual([
				{ id: "fenced" },
			]);

			await expect(
				transaction(a.pool, async () => {
					await transaction(b.pool, async () => {
						await a.pool.query("insert into items values('a')");
						await b.pool.query("insert into items values('b')");
						await expect(
							transaction(a.pool, async () => undefined),
						).rejects.toThrow("already open on this database");
						await expect(
							a.db.transaction(async () => undefined),
						).rejects.toThrow("already open on this database");
					});
					throw new Error("rollback A");
				}),
			).rejects.toThrow("rollback A");
			expect((await a.pool.query("select id from items")).rows).toEqual([
				{ id: "fenced" },
			]);
			expect((await b.pool.query("select id from items")).rows).toEqual([
				{ id: "b" },
			]);
		} finally {
			await a.pool.end();
			await b.pool.end();
		}
	}, 30_000);
});

const server = process.env.TEST_DATABASE_URL?.startsWith("postgres")
	? process.env.TEST_DATABASE_URL
	: undefined;
describe.skipIf(!server)("transactions on PostgreSQL", () => {
	async function createDb() {
		const name = `transaction_${randomUUID().replaceAll("-", "")}`;
		const admin = new pg.Pool({ connectionString: server });
		await admin.query(`CREATE DATABASE "${name}"`);
		const url = new URL(server ?? "");
		url.pathname = `/${name}`;
		const opened = openDatabase(url.href, { max: 20 });
		return {
			...opened,
			url: url.href,
			async close() {
				await opened.pool.end();
				await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
				await admin.end();
			},
		};
	}

	it("enforces concurrent quotas, advisory locks, fences, write-skew retries and liveSession locks", async () => {
		const { pool, close, url } = await createDb();
		const other = openDatabase(url).pool;
		try {
			await pool.query(
				"create table quota(id text primary key, used int not null, allowance int not null)",
			);
			await pool.query("insert into quota values('q',0,10)");
			const admitted = await Promise.all(
				Array.from({ length: 30 }, () =>
					transaction(
						pool,
						async (tx) =>
							(
								await tx.query(
									"update quota set used=used+1 where id='q' and used<allowance returning used",
								)
							).rowCount === 1,
					),
				),
			);
			expect(admitted.filter(Boolean)).toHaveLength(10);

			await pool.query("create table claims(id text primary key, key text)");
			const claimed = await Promise.all(
				Array.from({ length: 10 }, () =>
					transaction(pool, async (tx) => {
						await advisoryLock(tx, "claim:k");
						if ((await tx.query("select 1 from claims where key='k'")).rowCount)
							return false;
						await tx.query("insert into claims values($1,'k')", [randomUUID()]);
						return true;
					}),
				),
			);
			expect(claimed.filter(Boolean)).toHaveLength(1);

			await pool.query(
				'create table session(id text primary key, "userId" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz not null default now())',
			);
			await pool.query(
				"insert into session values('s','u',now()+interval '1 hour',now())",
			);
			let first = true;
			const live = await transaction(pool, async (tx) => {
				await tx.query("select 1 from session where id='s'");
				if (first) {
					first = false;
					await other.query("delete from session where id='s'");
				}
				return liveSession(tx, { userId: "u", sessionId: "s" });
			});
			expect(live).toBe(false);
		} finally {
			await other.end();
			await close();
		}
	});
});
