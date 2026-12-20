import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAccountService } from "../apps/web/src/server/accounts";
import {
	createInstanceDestinationPolicy,
	permittedAddress,
} from "../apps/web/src/server/network";
import {
	createOperatorRouter,
	createOperatorService,
} from "../apps/web/src/server/operator";
import { defaultOperatorSettings } from "../apps/web/src/server/operator-schema";
import {
	bucketCount,
	createTelemetryService,
	telemetryDestination,
	telemetryPayload,
} from "../apps/web/src/server/telemetry";
import type { Actor } from "../packages/api/src/contract";
import { createAccountTestDatabase } from "./account-database";
import { recordPinnedConnections, runsOnBun } from "./pinned-connections";

const rebinding = vi.hoisted(() => ({ preflight: 0, connected: 0 }));
vi.mock("node:dns/promises", async (original) => {
	const actual = await original<typeof import("node:dns/promises")>();
	return {
		...actual,
		lookup: async (hostname: string, options: unknown) => {
			if (hostname === "rebind.fixture.invalid") {
				rebinding.preflight++;
				return [{ address: "1.1.1.1", family: 4 }];
			}
			if (hostname === "rebind-public.fixture.invalid")
				return [{ address: "10.0.0.1", family: 4 }];
			return actual.lookup(
				hostname,
				options as import("node:dns").LookupAllOptions,
			);
		},
	};
});
vi.mock("node:dns", async (original) => {
	const actual = await original<typeof import("node:dns")>();
	return {
		...actual,
		lookup: (
			hostname: string,
			options: unknown,
			cb: (e: Error | null, a: unknown) => void,
		) => {
			if (hostname === "rebind.fixture.invalid") {
				rebinding.connected++;
				cb(null, [{ address: "127.0.0.1", family: 4 }]);
				return;
			}
			if (hostname === "rebind-public.fixture.invalid") {
				rebinding.connected++;
				cb(null, [{ address: "1.1.1.1", family: 4 }]);
				return;
			}
			return actual.lookup(
				hostname,
				options as import("node:dns").LookupAllOptions,
				cb as never,
			);
		},
	};
});

it("validates noncontent telemetry schema, buckets, destinations, and IP address classification", () => {
	const counts = {
		users: "1-9",
		connections: "0",
		agents: "0",
		operations: "0",
		errors: "0",
	};
	expect(
		telemetryPayload.safeParse({ schemaVersion: 1, period: "day", counts })
			.success,
	).toBe(true);
	for (const bad of [
		{ email: "a@b.c" },
		{ installationId: "x" },
		{ date: "2026-10-19" },
	])
		expect(
			telemetryPayload.safeParse({
				schemaVersion: 1,
				period: "day",
				counts,
				...bad,
			}).success,
		).toBe(false);
	expect(
		telemetryPayload.safeParse({
			schemaVersion: 1,
			period: "day",
			counts: { ...counts, operations: 123 },
		}).success,
	).toBe(false);
	expect(
		[0, 1, 9, 10, 99, 100, 999, 1000, 9999, 10000].map(bucketCount),
	).toEqual([
		"0",
		"1-9",
		"1-9",
		"10-99",
		"10-99",
		"100-999",
		"100-999",
		"1000-9999",
		"1000-9999",
		"10000+",
	]);
	expect(telemetryDestination(undefined)).toBeUndefined();
	for (const url of [
		"http://host.invalid/collect",
		"https://u:p@host.invalid/",
		"https://host.invalid/?t=x",
		"https://host.invalid/#id",
	])
		expect(() => telemetryDestination(url)).toThrow();
	for (const ip of [
		"127.0.0.1",
		"10.1.2.3",
		"::1",
		"fd00::1",
		"::ffff:192.168.1.1",
	]) {
		expect(permittedAddress(ip, false)).toBe(false);
		expect(permittedAddress(ip, true)).toBe(true);
	}
	for (const ip of [
		"169.254.169.254",
		"0.0.0.0",
		"224.0.0.1",
		"fe80::1",
		"100.100.100.200",
	])
		expect(permittedAddress(ip, true)).toBe(false);
	expect(permittedAddress("1.1.1.1", false)).toBe(true);
});

describe.skipIf(!process.env.TEST_BASE_URL)(
	"operator and anonymous telemetry PostgreSQL integration",
	() => {
		let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
		let operator: ReturnType<typeof createOperatorService>;
		let policy: ReturnType<typeof createInstanceDestinationPolicy>;
		let admin: Actor, regular: Actor, stale: Actor;
		const revoked = vi.fn(async (_id: string) => {});

		async function person(isOperator = false, old = false) {
			const id = randomUUID(),
				sessionId = randomUUID();
			await database.pool.query(
				'insert into "user"(id,name,email) values($1,$2,$3)',
				[id, "Private name", `${id}@test.invalid`],
			);
			await database.pool.query(
				'insert into profiles("userId",operator) values($1,$2)',
				[id, isOperator],
			);
			await database.pool.query(
				'insert into session(id,token,"userId","expiresAt","createdAt") values($1,$2,$3,now()+interval \'1 day\',now()-$4::double precision*interval \'1 minute\')',
				[sessionId, randomUUID(), id, old ? 11 : 0],
			);
			return { userId: id, scopeId: id, sessionId };
		}

		beforeAll(async () => {
			database = await createAccountTestDatabase({ privateNetworks: false });
			policy = createInstanceDestinationPolicy(database.pool, {
				embedded: false,
			});
			operator = createOperatorService(database.pool, {
				accounts: createAccountService(database.pool),
				baseURL: "https://instance.invalid",
				revokeUserConnections: revoked,
				privateNetworkDefault: false,
				settingsSaved: policy.invalidate,
			});
			admin = await person(true);
			regular = await person();
			stale = await person(true, true);
		});
		afterAll(async () => {
			await database?.close();
		});

		it("enforces operator auth, invites, open registration, suspension/deletion and audit", async () => {
			expect(await operator.settings(admin)).toEqual(defaultOperatorSettings);
			// Before an operator saves settings, a server deployment refuses private networks
			// and local mode allows them.
			const loopback = new URL("http://127.0.0.1:9");
			await expect(policy.validateDestination(loopback)).rejects.toThrow(
				"not permitted",
			);
			await expect(
				createInstanceDestinationPolicy(database.pool, {
					embedded: true,
				}).validateDestination(loopback),
			).resolves.toBeUndefined();
			expect(
				await operator.canRegister("nobody@test.invalid", "", false, false),
			).toBe(false);
			await expect(operator.users(regular)).rejects.toThrow();
			await expect(
				operator.settings({ ...admin, sessionId: regular.sessionId }),
			).rejects.toThrow();
			await expect(operator.invite(stale, {})).rejects.toThrow("Sign in again");
			expect(Object.keys(createOperatorRouter(operator))).not.toContain(
				"emergencyReset",
			);

			const inv = await operator.invite(admin, { expiresInHours: 2 });
			const tok = inv.url.split("/").at(-1) ?? "";
			const accounts = createAccountService(database.pool);
			expect(
				(
					await Promise.all(
						Array.from({ length: 4 }, () =>
							accounts.consumeInvitation(
								"free@users.invalid",
								tok,
								false,
								false,
							),
						),
					)
				).filter(Boolean),
			).toHaveLength(1);
			const bound = await operator.invite(admin, {
				email: "INVITED@test.invalid",
				expiresInHours: 1,
			});
			const btok = bound.url.split("/").at(-1) ?? "";
			expect(
				await operator.canRegister("other@test.invalid", btok, true, true),
			).toBe(false);
			expect(
				await operator.canRegister("invited@test.invalid", btok, false, true),
			).toBe(false);
			const list = await operator.invitations(admin);
			expect(JSON.stringify(list)).not.toContain(btok);
			await operator.revokeInvitation(admin, list[0].id);
			expect(
				await operator.canRegister("invited@test.invalid", btok, true, true),
			).toBe(false);
			await expect(
				operator.invite(admin, { expiresInHours: 169 }),
			).rejects.toThrow();

			await operator.saveSettings(admin, {
				...defaultOperatorSettings,
				registrationPolicy: "open",
			});
			expect(
				await operator.canRegister("new@test.invalid", "", false, false),
			).toBe(true);
			expect(
				await operator.canRegister("new@test.invalid", "", false, true),
			).toBe(false);
			expect(
				await operator.canRegister("new@test.invalid", "", true, true),
			).toBe(true);
			await operator.saveSettings(admin, defaultOperatorSettings);

			await expect(operator.suspend(admin, admin.userId, true)).rejects.toThrow(
				"own account",
			);
			await expect(operator.deleteUser(admin, regular.userId)).rejects.toThrow(
				"Suspend",
			);
			const dev = randomUUID(),
				ag = randomUUID();
			await database.pool.query(
				'insert into devices(id,"ownerId",label) values($1,$2,$3)',
				[dev, regular.userId, "Dev"],
			);
			await database.pool.query(
				'insert into agents(id,"ownerId","deviceId",label) values($1,$2,$3,$4)',
				[ag, regular.userId, dev, "Private agent"],
			);
			await database.pool.query(
				'insert into authorizations(id,"agentId","tokenHash") values($1,$2,$3)',
				[randomUUID(), ag, randomUUID()],
			);
			await operator.suspend(admin, regular.userId, true);
			expect(revoked).toHaveBeenCalledWith(regular.userId);
			expect(
				(
					await database.pool.query(
						'select "revokedAt" from authorizations where "agentId"=$1',
						[ag],
					)
				).rows[0].revokedAt,
			).toBeTruthy();
			await operator.deleteUser(admin, regular.userId);
			await expect(
				operator.suspend(admin, regular.userId, false),
			).rejects.toThrow("account-holder recovery");
			expect(JSON.stringify(await operator.users(admin))).not.toContain(
				"Private agent",
			);
		});

		it("collects daily noncontent telemetry, clears on opt-out, and enforces live network/DNS-rebinding policy", async () => {
			await database.pool.query(
				'insert into activity(id,"ownerId",agent,connection,method,target,outcome,"durationMs","createdAt") values($1,$2,$3,$4,$5,$6,$7,1,now()-interval \'1 day\')',
				[
					randomUUID(),
					regular.userId,
					"Ag",
					"https://sensitive.invalid/mcp",
					"tools/call",
					"secret-tool",
					"error",
				],
			);
			let fail = true;
			const payloads: unknown[] = [];
			const deliver = vi.fn(async (_u: string, p: unknown) => {
				if (fail) throw new Error("never persist me");
				payloads.push(p);
			});
			await operator.saveSettings(admin, defaultOperatorSettings);
			const svc = createTelemetryService(database.pool, {
				destination: "https://collector.invalid/api/telemetry",
				deliver,
			});
			await Promise.all([svc.tick(), svc.tick()]);
			expect(deliver).toHaveBeenCalledTimes(1);
			expect(
				JSON.stringify(
					(await database.pool.query("select * from telemetry_outbox")).rows[0],
				),
			).not.toContain("never persist me");
			fail = false;
			await database.pool.query(
				'update telemetry_outbox set "availableAt"=now()',
			);
			await svc.tick();
			expect(telemetryPayload.parse(payloads[0]).counts).toEqual({
				users: "1-9",
				agents: "1-9",
				connections: "0",
				operations: "1-9",
				errors: "1-9",
			});
			await database.pool.query(
				"insert into telemetry_outbox(day,payload) values(current_date-1,$1)",
				[payloads[0]],
			);
			await operator.saveSettings(admin, {
				...defaultOperatorSettings,
				telemetryEnabled: false,
			});
			await svc.tick();
			expect(
				(await database.pool.query("select * from telemetry_outbox")).rowCount,
			).toBe(0);

			const noDest = vi.fn();
			await database.pool.query("delete from telemetry_daily");
			await createTelemetryService(database.pool, { deliver: noDest }).tick();
			expect(noDest).not.toHaveBeenCalled();

			// DNS rebinding & live allowPrivateNetwork toggle
			await operator.saveSettings(admin, {
				...defaultOperatorSettings,
				allowPrivateNetwork: false,
			});
			const pinned = runsOnBun ? recordPinnedConnections() : undefined;
			try {
				await expect(
					policy.fetch("https://rebind.fixture.invalid"),
				).rejects.toThrow("fetch failed");
				expect(rebinding.preflight).toBe(1);
				expect(rebinding.connected).toBe(pinned ? 0 : 1);
				await operator.saveSettings(admin, {
					...defaultOperatorSettings,
					allowPrivateNetwork: true,
				});
				await expect(
					policy.fetch("http://rebind-public.fixture.invalid"),
				).rejects.toThrow("fetch failed");
			} finally {
				pinned?.restore();
			}

			const server = createServer((_req, res) => res.end("local fixture"));
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
			const addr = server.address();
			if (!addr || typeof addr === "string") throw new Error("No port");
			const url = new URL(`http://127.0.0.1:${addr.port}`);
			try {
				expect(await (await policy.fetch(url)).text()).toBe("local fixture");
				await operator.saveSettings(admin, {
					...defaultOperatorSettings,
					allowPrivateNetwork: false,
				});
				await expect(policy.validateDestination(url)).rejects.toThrow(
					"not permitted",
				);
				await expect(
					policy.validateDestination(new URL("http://169.254.169.254")),
				).rejects.toThrow();
			} finally {
				await new Promise<void>((r, j) =>
					server.close((e) => (e ? j(e) : r())),
				);
			}
		});
	},
);
