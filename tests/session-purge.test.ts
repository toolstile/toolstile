import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	purgeExpiredOAuth,
	purgeExpiredSessions,
} from "../packages/database/src/index";
import { createAccountTestDatabase } from "./account-database";

describe.skipIf(!process.env.TEST_BASE_URL)("expired session purge", () => {
	let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	const userId = randomUUID();
	const q = (text: string, values: unknown[] = []) =>
		storage.pool.query(text, values);

	beforeAll(async () => {
		storage = await createAccountTestDatabase();
		await q('insert into "user"(id,name,email) values($1,$2,$3)', [
			userId,
			"Fixture",
			`${userId}@test.invalid`,
		]);
	});
	afterAll(async () => {
		await storage?.close();
	});

	async function session(ms: number) {
		const id = randomUUID();
		await q(
			`insert into session(id,token,"expiresAt","userId","ipAddress","userAgent") values($1,$2,now()+$3::double precision*interval '1 millisecond',$4,'192.0.2.1','fixture')`,
			[id, randomUUID(), ms, userId],
		);
		return id;
	}
	const ids = async (table: string, col: string, values: string[]) =>
		new Set(
			(
				await q(
					`select "${col}" as id from "${table}" where "${col}" IN (SELECT value FROM jsonb_array_elements_text($1))`,
					[values],
				)
			).rows.map((r) => r.id),
		);

	it("purges expired sessions in bounded batches, cascades OAuth selections and cleans abandoned CLI codes", async () => {
		const active = await session(86400000),
			grace = await session(-1800000);
		const stale = await Promise.all(
			Array.from({ length: 5 }, () => session(-7200000)),
		);
		await q(
			`insert into oauth_flow_selection(id,"sessionId","userId","referenceId","expiresAt") values($1,$2,$3,'ref',now()+interval '1 hour')`,
			[randomUUID(), stale[0], userId],
		);

		expect(
			await purgeExpiredSessions(storage.pool, { batch: 2, batches: 2 }),
		).toBe(4);
		expect(
			await purgeExpiredSessions(storage.pool, { batch: 2, batches: 2 }),
		).toBe(1);
		expect(await ids("session", "id", [active, grace, ...stale])).toEqual(
			new Set([active, grace]),
		);
		expect(
			(
				await q('select 1 from oauth_flow_selection where "sessionId"=$1', [
					stale[0],
				])
			).rowCount,
		).toBe(0);

		// CLI device codes & links
		const codes = await Promise.all(
			[-7200000, -1800000, 600000].map(async (ms) => {
				const id = randomUUID();
				await q(
					`insert into device_code(id,"deviceCode","userCode","userId","expiresAt",status) values($1,$2,$3,$4,now()+$5::double precision*interval '1 millisecond','pending')`,
					[id, randomUUID(), randomUUID(), userId, ms],
				);
				return id;
			}),
		);
		const dev = randomUUID();
		await q('insert into devices(id,"ownerId",label) values($1,$2,$3)', [
			dev,
			userId,
			"CLI",
		]);
		const links = await Promise.all(
			[
				[7200000, null],
				[600000, null],
				[7200000, active],
			].map(async ([age, sid]) => {
				const dc = randomUUID();
				await q(
					`insert into cli_device_links("deviceCode","userId","deviceId","sessionId","createdAt") values($1,$2,$3,$4,now()-$5::double precision*interval '1 millisecond')`,
					[dc, userId, dev, sid, age],
				);
				return dc;
			}),
		);
		expect(await purgeExpiredSessions(storage.pool)).toBe(0);
		expect(await ids("device_code", "id", codes)).toEqual(
			new Set(codes.slice(1)),
		);
		expect(await ids("cli_device_links", "deviceCode", links)).toEqual(
			new Set(links.slice(1)),
		);
	});

	it("purges unusable OAuth tokens, selections and abandoned registrations while keeping pinned rows", async () => {
		const mkClient = async (age: number, disc: string | null = null) => {
			const cid = randomUUID();
			await q(
				`insert into "oauthClient"(id,"clientId","redirectUris","clientDiscoveryId","createdAt") values($1,$2,'["http://127.0.0.1/cb"]',$3,now()-$4::double precision*interval '1 millisecond')`,
				[randomUUID(), cid, disc, age],
			);
			return cid;
		};
		const mkRefresh = async (cid: string, exp: number) => {
			const id = randomUUID();
			await q(
				`insert into "oauthRefreshToken"(id,token,"clientId","userId","expiresAt","createdAt",scopes) values($1,$2,$3,$4,now()+$5::double precision*interval '1 millisecond',now(),'["mcp:access"]')`,
				[id, randomUUID(), cid, userId, exp],
			);
			return id;
		};
		const mkAccess = async (
			cid: string,
			exp: number,
			rid: string | null = null,
		) => {
			const id = randomUUID();
			await q(
				`insert into "oauthAccessToken"(id,token,"clientId","userId","refreshId","expiresAt","createdAt",scopes) values($1,$2,$3,$4,$5,now()+$6::double precision*interval '1 millisecond',now(),'["mcp:access"]')`,
				[id, randomUUID(), cid, userId, rid, exp],
			);
			return id;
		};
		const live = await mkClient(3456000000),
			abandoned = await mkClient(3456000000),
			recent = await mkClient(86400000),
			discovered = await mkClient(3456000000, "cimd"),
			consented = await mkClient(3456000000);
		await q(
			`insert into "oauthConsent"(id,"clientId","userId",scopes,"createdAt","updatedAt") values($1,$2,$3,'["mcp:access"]',now(),now())`,
			[randomUUID(), consented, userId],
		);
		const activeRef = await mkRefresh(live, 1728000000),
			staleRef = await mkRefresh(live, -172800000),
			pinnedRef = await mkRefresh(live, -172800000),
			graceRef = await mkRefresh(live, -3600000);
		const activeAcc = await mkAccess(live, 3600000, activeRef),
			staleAcc = await mkAccess(live, -7200000, staleRef),
			pinnedAcc = await mkAccess(live, 3600000, pinnedRef),
			graceAcc = await mkAccess(live, -600000);
		const sels = await Promise.all(
			[-7200000, -600000, 3600000].map(async (exp) => {
				const id = randomUUID();
				await q(
					`insert into oauth_flow_selection(id,"sessionId","userId","referenceId","expiresAt") values($1,$2,$3,'ref',now()+$4::double precision*interval '1 millisecond')`,
					[id, await session(86400000), userId, exp],
				);
				return id;
			}),
		);

		expect(await purgeExpiredOAuth(storage.pool)).toBe(4);
		expect(
			await ids("oauthAccessToken", "id", [
				activeAcc,
				staleAcc,
				pinnedAcc,
				graceAcc,
			]),
		).toEqual(new Set([activeAcc, pinnedAcc, graceAcc]));
		expect(
			await ids("oauthRefreshToken", "id", [
				activeRef,
				staleRef,
				pinnedRef,
				graceRef,
			]),
		).toEqual(new Set([activeRef, pinnedRef, graceRef]));
		expect(await ids("oauth_flow_selection", "id", sels)).toEqual(
			new Set(sels.slice(1)),
		);
		expect(
			await ids("oauthClient", "clientId", [
				live,
				abandoned,
				recent,
				discovered,
				consented,
			]),
		).toEqual(new Set([live, recent, discovered, consented]));
	});
});
