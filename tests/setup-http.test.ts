import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SetupRouter } from "../apps/web/src/server/setup";
import {
	createORPCClient,
	type RouterClient,
	RPCLink,
} from "../apps/web/test-support/setup-rpc";
import { alias } from "../packages/gateway/src/index";
import { apiClient, signUpInvited, startFixture } from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"guided setup over authenticated HTTP",
	() => {
		const base = process.env.TEST_BASE_URL ?? "http://127.0.0.1:4310";
		let backend: typeof import("../apps/web/src/server/runtime");
		let cookie = "";
		let fixture: Awaited<ReturnType<typeof startFixture>>;
		const headers = () => ({ cookie, origin: base });
		const api = () => apiClient(base, cookie);
		const setup = createORPCClient<RouterClient<SetupRouter>>(
			new RPCLink({ url: `${base}/api/rpc`, headers }),
		);

		beforeAll(async () => {
			backend = await import("../apps/web/src/server/runtime");
			fixture = await startFixture();
			const res = await signUpInvited(backend.pool, base, {
				name: "Setup HTTP fixture",
			});
			expect(res.response.status).toBe(200);
			cookie = res.cookie;
		});
		afterAll(async () => {
			await fixture?.close();
			await backend?.pool.end();
		});

		it("persists skip/resume, verifies without calling tools, distinguishes dashboard vs agent first call and completes", async () => {
			const conn = await api().addConnection({
				label: "Setup fixture",
				url: fixture.url,
				transport: "http",
				headers: {},
			});
			const dev = await api().addDevice({ label: "Setup fixture" });
			const agent = await api().addAgent({
				label: "Setup fixture",
				deviceId: dev.id,
				expiresInDays: 90,
			});
			const input = {
				client: "codex" as const,
				connectionId: conn.id,
				agentId: agent.id,
				step: "access" as const,
				action: "save" as const,
			};

			expect((await setup.saveSetup(input)).completed.access).toBe(false);
			await expect(setup.verifySetup(input)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await setup.saveSetup({ ...input, action: "skip" });
			expect((await setup.setupStatus()).status).toBe("skipped");
			await setup.saveSetup({ ...input, action: "resume" });
			expect((await setup.setupStatus()).agentId).toBe(agent.id);

			await api().saveGrant({
				from: { agentId: agent.id, connectionId: conn.id, version: null },
				rules: {
					full: false,
					allow: { tools: ["read_docs"], resources: [], prompts: [] },
					block: { tools: ["delete_note"], resources: [], prompts: [] },
				},
			});
			expect((await setup.verifySetup(input)).completed.verify).toBe(true);
			expect(fixture.calls()).toBe(0);
			await expect(
				api().testTool({ ...input, name: "delete_note", arguments: {} }),
			).rejects.toThrow();
			await api().testTool({ ...input, name: "read_docs", arguments: {} });
			expect(fixture.calls()).toBe(1);
			expect(await setup.setupFirstCall()).toEqual({ firstCall: null });

			const client = new Client({ name: "setup-http-agent", version: "1" });
			try {
				await client.connect(
					new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
						requestInit: {
							headers: { Authorization: `Bearer ${agent.token}` },
						},
					}),
				);
				await client.callTool({
					name: alias(conn.id, "read_docs"),
					arguments: {},
				});
			} finally {
				await client.close();
			}
			expect(fixture.calls()).toBe(2);

			const { firstCall } = await setup.setupFirstCall();
			expect(firstCall).toMatchObject({ target: "read_docs" });
			expect(
				(await setup.saveSetup({ ...input, step: "verify", action: "finish" }))
					.status,
			).toBe("finished");
			await api().verify({ id: conn.id });
			const checks = await backend.pool.query(
				`SELECT "agentId",origin FROM activity WHERE "connectionId"=$1 AND agent='Dashboard'`,
				[conn.id],
			);
			expect(checks.rows[0]).toEqual({ agentId: null, origin: "dashboard" });
			await api().revokeAgent({ id: agent.id });
			expect((await setup.setupStatus()).completed.verify).toBe(false);
		});
	},
);
