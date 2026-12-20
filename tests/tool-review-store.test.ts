import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createToolReviewStore } from "../packages/api/src/tool-review-server";
import type { Pool } from "../packages/database/src/sql";
import { observeTool } from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./account-database";

describe.skipIf(!process.env.TEST_DATABASE_URL)("tool review store", () => {
	let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let pool: Pool;
	const owner = randomUUID(),
		connectionId = randomUUID();
	const actor = { userId: owner, scopeId: owner, sessionId: "s" };
	let live = [
		observeTool({ name: "read", description: "Read", inputSchema: {} }),
		observeTool({ name: "write", description: "Write", inputSchema: {} }),
	];
	const waiting: string[][] = [];
	let reviewer = true;
	let store: ReturnType<typeof createToolReviewStore>;

	beforeAll(async () => {
		storage = await createAccountTestDatabase();
		pool = storage.pool;
		await pool.query(
			`insert into "user" (id, name, email, "emailVerified") values ($1, 'Owner', $2, true)`,
			[owner, `${owner}@example.test`],
		);
		await pool.query(
			`insert into connections (id, "ownerId", label, url, "encryptedHeaders") values ($1, $2, 'Docs', 'https://docs.example.test/mcp', 'x')`,
			[connectionId, owner],
		);
		store = createToolReviewStore({
			pool,
			fences: (a) => [{ rank: 1, key: `user:${a.userId}` }],
			tables: {
				settings: "tool_review_settings",
				definitions: "tool_definitions",
				reviews: "tool_reviews",
			},
			authorize: async () => ({ canReview: reviewer }),
			visible: async () => [{ id: connectionId, label: "Docs" }],
			baseline: async () => live,
			waiting: async (_s, _c, tools) => {
				waiting.push(tools);
			},
		});
	}, 30000);
	afterAll(async () => {
		await storage?.close();
	});
	const review = async () =>
		(await store.forConnections(pool, owner, [connectionId])).get(connectionId);

	it("baselines on enable, tracks/deduplicates/accepts changes, enforces reviewer role, and clears on disable", async () => {
		expect(await review()).toBeUndefined();
		await store.services.setToolReview(actor, { connectionId, enabled: true });
		expect(Object.fromEntries((await review())?.reviewed ?? [])).toEqual({
			read: live[0].digest,
			write: live[1].digest,
		});

		const changed = observeTool({
			name: "write",
			description: "Write and publish",
			inputSchema: {},
		});
		const added = observeTool({ name: "delete", inputSchema: {} });
		const cur = await review();
		await cur?.observe([changed, added]);
		await cur?.observe([changed, added]);
		expect(waiting).toEqual([["write", "delete"]]);

		const again = observeTool({
			name: "write",
			description: "Write, publish and share",
			inputSchema: {},
		});
		await cur?.observe([again]);
		await expect(
			store.services.acceptToolChanges(actor, {
				connectionId,
				tools: [{ name: "write", digest: changed.digest }],
			}),
		).rejects.toThrow(/changed again/);
		await store.services.acceptToolChanges(actor, {
			connectionId,
			tools: [{ name: "write", digest: again.digest }],
		});
		expect((await review())?.reviewed.get("write")).toBe(again.digest);
		expect((await store.services.toolReviewSummary(actor)).connections).toEqual(
			[{ connectionId, label: "Docs", enabled: true, pending: 1 }],
		);

		// Duplicate name in single listing keeps latest
		const dup2 = observeTool({
			name: "twice",
			description: "B",
			inputSchema: {},
		});
		await cur?.observe([
			observeTool({ name: "twice", description: "A", inputSchema: {} }),
			dup2,
		]);
		expect(
			(
				await pool.query(
					"select digest from tool_definitions where name='twice'",
				)
			).rows,
		).toEqual([{ digest: dup2.digest }]);

		// Non-reviewer denied
		reviewer = false;
		try {
			await expect(
				store.services.setToolReview(actor, { connectionId, enabled: false }),
			).rejects.toThrow(/access denied/);
		} finally {
			reviewer = true;
		}

		// Disable clears everything & ignores late observations
		await store.services.setToolReview(actor, { connectionId, enabled: false });
		expect(await review()).toBeUndefined();
		await cur?.observe([observeTool({ name: "late", inputSchema: {} })]);
		expect(
			(
				await pool.query(
					"select (select count(*) from tool_definitions) as d, (select count(*) from tool_reviews) as r",
				)
			).rows[0],
		).toEqual({ d: 0, r: 0 });
		live = [
			observeTool({ name: "read", description: "Read v2", inputSchema: {} }),
		];
		await store.services.setToolReview(actor, { connectionId, enabled: true });
		expect(Object.fromEntries((await review())?.reviewed ?? [])).toEqual({
			read: live[0].digest,
		});
	});
	it("baselines and accepts many tools at once, all or nothing", async () => {
		await store.services.setToolReview(actor, { connectionId, enabled: false });
		const many = Array.from({ length: 60 }, (_, index) =>
			observeTool({ name: `tool_${index}`, inputSchema: {} }),
		);
		// A server listing a name twice baselines its first version.
		live = [
			...many,
			observeTool({ name: "tool_0", description: "Later", inputSchema: {} }),
		];
		await store.services.setToolReview(actor, { connectionId, enabled: true });
		const baseline = (await review())?.reviewed;
		expect(baseline?.size).toBe(60);
		expect(baseline?.get("tool_0")).toBe(many[0].digest);

		const changed = many.map((tool) =>
			observeTool({ name: tool.name, description: "Changed", inputSchema: {} }),
		);
		await (await review())?.observe(changed);
		const accept = changed.map(({ name, digest }) => ({ name, digest }));
		// One version that was never observed refuses the whole acceptance.
		await expect(
			store.services.acceptToolChanges(actor, {
				connectionId,
				tools: [...accept, { name: "tool_5", digest: "f".repeat(64) }],
			}),
		).rejects.toThrow(/tool_5 changed again/);
		expect((await review())?.reviewed.get("tool_1")).toBe(many[1].digest);

		await store.services.acceptToolChanges(actor, {
			connectionId,
			tools: accept,
		});
		const reviewed = (await review())?.reviewed;
		expect(
			changed.every((tool) => reviewed?.get(tool.name) === tool.digest),
		).toBe(true);
		// The superseded definitions of accepted tools are gone.
		expect(
			(
				await pool.query(
					`select count(*)::int as n from tool_definitions where "connectionId"=$1`,
					[connectionId],
				)
			).rows[0].n,
		).toBe(60);
	});
});
