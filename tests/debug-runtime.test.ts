import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "../packages/api/src/contract";
import { emptyRules } from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./account-database";
import { startFixture } from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"self-hosted live capture wiring",
	() => {
		let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>,
			fixture: Awaited<ReturnType<typeof startFixture>>;
		let runtime: typeof import("../apps/web/src/server/runtime");
		const uid = randomUUID();
		const actor: Actor = { userId: uid, scopeId: uid };
		let connectionId: string, agentId: string;

		beforeAll(async () => {
			storage = await createAccountTestDatabase();
			vi.stubEnv("DATABASE_URL", storage.url);
			vi.stubEnv("TOOLSTILE_TELEMETRY_URL", "");
			runtime = await import("../apps/web/src/server/runtime");
			fixture = await startFixture();
			await runtime.pool.query(
				"insert into \"user\"(id,name,email) values($1,'Debug user',$2)",
				[uid, `${uid}@test.invalid`],
			);
			connectionId = (
				await runtime.services.addConnection(actor, {
					label: "Capture",
					url: fixture.url,
					transport: "http",
					authentication: "headers",
					headers: { Authorization: "Bearer local-header-secret" },
				})
			).id;
			const dev = await runtime.services.addDevice(actor, "Capture dev");
			agentId = (
				await runtime.services.addAgent(actor, {
					deviceId: dev.id,
					label: "Capture ag",
					expiresInDays: null,
				})
			).id;
			await runtime.services.saveGrant(actor, {
				from: { agentId, connectionId, version: null },
				rules: { ...emptyRules(), full: true },
			});
		});
		afterAll(async () => {
			await fixture.close();
			await runtime.pool.end();
			await storage.close();
			vi.unstubAllEnvs();
		});

		const call = () =>
			runtime.services.testTool(actor, {
				agentId,
				connectionId,
				name: "read_docs",
				arguments: {
					text: "local-debug-content",
					access_token: "local-oauth-secret",
				},
			});

		it("captures opt-in encrypted redacted payloads and stops on explicit stop or revocation", async () => {
			await call();
			expect((await runtime.services.debugStatus(actor)).payloads).toEqual([]);
			await runtime.services.startDebug(actor, {
				agentIds: [agentId],
				connectionIds: [connectionId],
			});
			await call();
			const status = await runtime.services.debugStatus(actor);
			expect(status.payloads).toHaveLength(1);
			const payload = await runtime.services.debugPayload(
				actor,
				status.payloads[0].id,
			);
			expect(payload.arguments).toEqual({
				text: "local-debug-content",
				access_token: "[redacted]",
			});
			expect(JSON.stringify(payload)).not.toContain("local-header-secret");
			const row = (
				await runtime.pool.query(
					'select a.method,p."encryptedPayload" from activity a join debug_payloads p on p.id=a.id where a.id=$1',
					[status.payloads[0].id],
				)
			).rows[0];
			expect(row.method).toBe("tools/call");
			expect(row.encryptedPayload).not.toContain("local-debug-content");

			await runtime.services.stopDebug(actor, status.sessions[0].id);
			await call();
			expect((await runtime.services.debugStatus(actor)).payloads).toHaveLength(
				1,
			);
			await runtime.services.startDebug(actor, {
				agentIds: [agentId],
				connectionIds: [connectionId],
			});
			await runtime.services.revokeAgent(actor, agentId);
			await expect(call()).rejects.toThrow();
			expect((await runtime.services.debugStatus(actor)).payloads).toHaveLength(
				1,
			);
		});
	},
);
