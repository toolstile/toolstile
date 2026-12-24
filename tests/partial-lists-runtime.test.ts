import { randomUUID } from "node:crypto";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultOperatorSettings } from "../apps/web/src/server/operator-schema";
import type { Actor } from "../packages/api/src/contract";
import { emptyRules } from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./account-database";
import { startFixture } from "./helpers";

const privateAdvice =
	"This address is on a private network, and this server doesn't allow those. An operator can allow private networks in Settings, under Instance.";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"lists and checks with failing connections",
	() => {
		let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>,
			fixture: Awaited<ReturnType<typeof startFixture>>;
		let runtime: typeof import("../apps/web/src/server/runtime");
		const uid = randomUUID();
		const actor: Actor = { userId: uid, scopeId: uid, sessionId: randomUUID() };
		let good: string, dead: string, client: Client;

		const connection = async (label: string, url: string) =>
			(
				await runtime.services.addConnection(actor, {
					label,
					url,
					transport: "http",
					authentication: "headers",
					headers: {},
				})
			).id;
		const allowPrivate = (allowPrivateNetwork: boolean) =>
			runtime.operatorService.saveSettings(actor, {
				...defaultOperatorSettings,
				allowPrivateNetwork,
			});
		const failures = async () =>
			(
				await runtime.pool.query(
					`select connection,outcome,origin,count(*)::int as n from activity where outcome<>'forwarded' group by connection,outcome,origin order by connection`,
				)
			).rows;

		beforeAll(async () => {
			storage = await createAccountTestDatabase();
			vi.stubEnv("DATABASE_URL", storage.url);
			vi.stubEnv("TOOLSTILE_TELEMETRY_URL", "");
			runtime = await import("../apps/web/src/server/runtime");
			fixture = await startFixture();
			await runtime.pool.query(
				"insert into \"user\"(id,name,email) values($1,'List user',$2)",
				[uid, `${uid}@test.invalid`],
			);
			await runtime.pool.query(
				'insert into profiles("userId",operator) values($1,true) on conflict("userId") do update set operator=true',
				[uid],
			);
			await runtime.pool.query(
				'insert into session(id,token,"userId","expiresAt") values($1,$2,$3,$4)',
				[actor.sessionId, randomUUID(), uid, new Date(Date.now() + 3_600_000)],
			);
			const stopped = await startFixture();
			good = await connection("Good", fixture.url);
			dead = await connection("Dead", stopped.url);
			await stopped.close();
			const device = await runtime.services.addDevice(actor, "List device");
			const agent = await runtime.services.addAgent(actor, {
				deviceId: device.id,
				label: "List agent",
				expiresInDays: null,
			});
			for (const connectionId of [good, dead])
				await runtime.services.saveGrant(actor, {
					from: { agentId: agent.id, connectionId, version: null },
					rules: { ...emptyRules(), full: true },
				});
			client = new Client({ name: "partial", version: "1" });
			await client.connect(
				new StreamableHTTPClientTransport(new URL("http://gateway.test/mcp"), {
					requestInit: { headers: { Authorization: `Bearer ${agent.token}` } },
					fetch: (input, init) => runtime.gateway(new Request(input, init)),
				}),
			);
		}, 30_000);
		afterAll(async () => {
			await client?.close();
			await fixture?.close();
			await runtime?.pool.end();
			await storage?.close();
			vi.unstubAllEnvs();
		});

		it("lists what works, records the unreachable connection and calls the working one", async () => {
			const result = await client.listTools();
			const names = result.tools.map(({ name }) => name);
			expect(names).toContain("get_my_access");
			expect(names).toContain("good__read_docs");
			expect(names.some((name) => name.startsWith("dead__"))).toBe(false);
			expect(result._meta?.["toolstile/unavailable"]).toMatchObject({
				connections: [{ connection: "Dead", reason: "upstream_error" }],
			});
			expect(await failures()).toEqual([
				{
					connection: "Dead",
					outcome: "upstream_error",
					origin: "agent",
					n: 1,
				},
			]);
			expect(
				(await client.callTool({ name: "good__read_docs", arguments: {} }))
					.isError,
			).toBeFalsy();
			await expect(
				client.callTool({ name: "dead__read_docs", arguments: {} }),
			).rejects.toThrow();
		});

		it("names the network settings when they refuse a connection, for the agent's list and the check", async () => {
			await runtime.pool.query("delete from activity");
			await allowPrivate(false);
			try {
				const result = await client.listTools();
				expect(result.tools.map(({ name }) => name)).toEqual([
					"search_catalog",
					"get_catalog_entry",
					"get_my_access",
				]);
				expect(JSON.stringify(result)).not.toContain("127.0.0.1");
				expect(await failures()).toEqual(
					["Dead", "Good"].map((connection) => ({
						connection,
						outcome: "address_refused",
						origin: "agent",
						n: 1,
					})),
				);
				await expect(
					runtime.services.verify(actor, good),
				).rejects.toMatchObject({ status: 424, message: privateAdvice });
			} finally {
				await allowPrivate(true);
			}
			// Allowing them again is enough: nothing was recorded as removed.
			await runtime.services.verify(actor, good);
			expect(
				(await client.listTools()).tools.map(({ name }) => name),
			).toContain("good__read_docs");
		});

		it("still refuses a revoked agent", async () => {
			const { rows } = await runtime.pool.query("select id from agents");
			await runtime.services.revokeAgent(actor, rows[0].id);
			await expect(client.listTools()).rejects.toThrow();
		});
	},
);
