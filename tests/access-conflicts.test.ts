import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accessVersion } from "../packages/api/src/access-version";
import type { Actor, Rules } from "../packages/api/src/contract";
import { emptyRules } from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./account-database";

const allow = (...tools: string[]): Rules => ({
	...emptyRules(),
	allow: { ...emptyRules().allow, tools },
});
const conflict = { code: "CONFLICT" };

it("versions rules by what they allow, not by how they are written", () => {
	const rules = { ...allow("a", "b"), requireApproval: [] };
	expect(accessVersion(rules)).toBe(accessVersion(allow("b", "a", "a")));
	const others = [
		emptyRules(),
		{ ...rules, full: true },
		{ ...rules, requireApproval: ["a"] },
		{ ...rules, block: rules.allow, allow: rules.block },
		{ ...rules, allow: { ...rules.block, prompts: ["a", "b"] } },
		{ ...rules, later: true },
	].map(accessVersion);
	expect(new Set([accessVersion(rules), ...others]).size).toBe(7);
});

describe.skipIf(!process.env.TEST_BASE_URL)("saving access", () => {
	let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let runtime: typeof import("../apps/web/src/server/runtime");
	const uid = randomUUID();
	const actor: Actor = { userId: uid, scopeId: uid };
	let deviceId: string;

	beforeAll(async () => {
		storage = await createAccountTestDatabase();
		vi.stubEnv("DATABASE_URL", storage.url);
		vi.stubEnv("TOOLSTILE_TELEMETRY_URL", "");
		runtime = await import("../apps/web/src/server/runtime");
		await runtime.pool.query(
			"insert into \"user\"(id,name,email) values($1,'Access user',$2)",
			[uid, `${uid}@test.invalid`],
		);
		deviceId = (await runtime.services.addDevice(actor, "Laptop")).id;
	});
	afterAll(async () => {
		await runtime.pool.end();
		await storage.close();
		vi.unstubAllEnvs();
	});

	/** A new agent and connection with nothing saved, as one agent's grant and as the all-agent rule. */
	async function target(kind: "agent" | "everyone") {
		const { services } = runtime;
		const connectionId = (
			await services.addConnection(actor, {
				label: "Tracker",
				url: "http://127.0.0.1:9/mcp",
				transport: "http",
				authentication: "headers",
				headers: {},
			})
		).id;
		const agentId = (
			await services.addAgent(actor, {
				deviceId,
				label: "Writer",
				expiresInDays: null,
			})
		).id;
		return {
			async load() {
				const data = await services.snapshot(actor);
				return kind === "agent"
					? data.grants.find((grant) => grant.agentId === agentId)
					: data.allAgentGrants.find(
							(grant) => grant.connectionId === connectionId,
						);
			},
			save: (rules: Rules, version: string | null) =>
				kind === "agent"
					? services.saveGrant(actor, {
							from: { agentId, connectionId, version },
							rules,
						})
					: services.saveAllAgentGrant(actor, {
							from: { connectionId, version },
							rules,
						}),
			remove: (version: string | null) =>
				services.removeAllAgentGrant(actor, {
					from: { connectionId, version },
				}),
		};
	}

	describe.each(["agent", "everyone"] as const)("%s", (kind) => {
		it("refuses an old tab after a newer block and keeps the block", async () => {
			const access = await target(kind);
			await access.save(allow("read", "drop"), null);
			const oldTab = await access.load();
			const blocked = {
				...allow("read"),
				block: { ...emptyRules().block, tools: ["drop"] },
			};
			await access.save(blocked, oldTab?.version ?? null);
			const stale = access.save(
				allow("read", "drop", "send"),
				oldTab?.version ?? null,
			);
			await expect(stale).rejects.toMatchObject(conflict);
			expect((await access.load())?.rules).toEqual(blocked);
		});

		it("lets exactly one of several saves at the same moment win", async () => {
			const access = await target(kind);
			// First with nothing stored, then from the same stored rules.
			for (const round of ["first", "second"]) {
				const from = (await access.load())?.version ?? null;
				const attempts = [1, 2, 3].map((n) => allow(`${round}_${n}`));
				const results = await Promise.allSettled(
					attempts.map((rules) => access.save(rules, from)),
				);
				const won = results.flatMap((result, index) =>
					result.status === "fulfilled" ? [index] : [],
				);
				expect(won).toHaveLength(1);
				for (const result of results)
					if (result.status === "rejected")
						expect(result.reason).toMatchObject(conflict);
				expect((await access.load())?.rules).toEqual(attempts[won[0]]);
			}
		});

		it("refuses a first save once access exists, and a later save once it is gone", async () => {
			const access = await target(kind);
			await access.save(allow("read"), null);
			await expect(access.save(allow("send"), null)).rejects.toMatchObject(
				conflict,
			);
			const other = await target(kind);
			const version = (await access.load())?.version ?? null;
			await expect(other.save(allow("send"), version)).rejects.toMatchObject(
				conflict,
			);
			expect(await other.load()).toBeUndefined();
		});

		it("accepts an unchanged save and keeps its version", async () => {
			const access = await target(kind);
			await access.save(allow("read", "send"), null);
			const before = await access.load();
			await access.save(allow("send", "read"), before?.version ?? null);
			expect((await access.load())?.version).toBe(before?.version);
		});
	});

	it("removes the all-agent rule only while it is the one that was read", async () => {
		const access = await target("everyone");
		await access.save(allow("read"), null);
		const old = (await access.load())?.version ?? null;
		await access.save(allow("send"), old);
		await expect(access.remove(old)).rejects.toMatchObject(conflict);
		await expect(access.remove(null)).rejects.toMatchObject(conflict);
		await access.remove((await access.load())?.version ?? null);
		expect(await access.load()).toBeUndefined();
	});
});
