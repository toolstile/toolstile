import { randomUUID } from "node:crypto";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { alias } from "../packages/gateway/src/index";
import {
	apiClient,
	modernFixture,
	serveFixture,
	signUpInvited,
	startFixture,
	startSessionFixture,
} from "./helpers";

const fullRules = (blockTools: string[] = []) => ({
	full: true,
	allow: { tools: [], resources: [], prompts: [] },
	block: { tools: blockTools, resources: [], prompts: [] },
});

describe.skipIf(!process.env.TEST_BASE_URL)(
	"HTTP authentication and user isolation",
	() => {
		const base = process.env.TEST_BASE_URL ?? "";
		let runtime: typeof import("../apps/web/src/server/runtime");
		let cookie = "";
		let otherCookie = "";

		beforeAll(async () => {
			runtime = await import("../apps/web/src/server/runtime");
		});
		afterAll(async () => {
			await runtime?.pool.end();
		});

		const api = () => apiClient(base, cookie);
		const otherApi = () => apiClient(base, otherCookie);

		it("enforces invitation-only signup, anonymous 401, user isolation, CSRF and cascade deletes", async () => {
			expect(
				(await signUpInvited(runtime.pool, base, { invited: false })).response
					.status,
			).toBe(403);
			expect(
				(
					await fetch(`${base}/api/rpc/snapshot`, {
						method: "POST",
						headers: { Origin: base, "Content-Type": "application/json" },
						body: "{}",
					})
				).status,
			).toBe(401);

			const a = await signUpInvited(runtime.pool, base);
			const b = await signUpInvited(runtime.pool, base);
			expect(a.response.status).toBe(200);
			expect(b.response.status).toBe(200);
			cookie = a.cookie;
			otherCookie = b.cookie;

			const conn = await api().addConnection({
				label: "Private fixture",
				url: "http://127.0.0.1:9999/mcp",
				transport: "http",
				headers: { Authorization: "Bearer hidden" },
			});
			expect((await otherApi().snapshot()).connections).toEqual([]);
			await expect(
				otherApi().removeConnection({ id: conn.id }),
			).rejects.toThrow();
			expect(JSON.stringify(await api().snapshot())).not.toContain("hidden");

			expect(
				(
					await fetch(`${base}/api/rpc/addDevice`, {
						method: "POST",
						headers: {
							cookie,
							Origin: "https://other.invalid",
							"Content-Type": "application/json",
						},
						body: JSON.stringify({ json: { label: "x" } }),
					})
				).status,
			).toBe(403);

			const dev = await api().addDevice({ label: "Cascade device" });
			const agent = await api().addAgent({
				label: "First",
				deviceId: dev.id,
				expiresInDays: 90,
			});
			expect(agent.token).toMatch(/^ts_/);
			await api().saveGrant({
				from: { agentId: agent.id, connectionId: conn.id, version: null },
				rules: fullRules(),
			});

			await expect(
				otherApi().renameDevice({ id: dev.id, label: "Stolen" }),
			).rejects.toThrow();
			await expect(
				api().renameDevice({ id: dev.id, label: "   " }),
			).rejects.toThrow();
			await api().renameDevice({ id: dev.id, label: "  Laptop  " });
			await api().renameAgent({ id: agent.id, label: "  Editor  " });
			expect(
				(await api().snapshot()).devices.find((d) => d.id === dev.id)?.label,
			).toBe("Laptop");

			const {
				rows: [owner],
			} = await runtime.pool.query(
				'select "ownerId" from devices where id=$1',
				[dev.id],
			);
			const eventId = randomUUID();
			await runtime.pool.query(
				'insert into activity(id,"ownerId",agent,connection,method,outcome,"durationMs") values($1,$2,$3,$4,$5,$6,1)',
				[eventId, owner.ownerId, "First", "Cascade", "tools/list", "success"],
			);

			await expect(otherApi().revokeDevice({ id: dev.id })).rejects.toThrow(
				"Unavailable or access denied",
			);
			await api().revokeDevice({ id: dev.id });
			const after = await api().snapshot();
			expect(after.devices.some((d) => d.id === dev.id)).toBe(false);
			expect(after.activity.find((e) => e.id === eventId)?.agent).toBe("First");
			expect(
				(
					await fetch(`${base}/mcp`, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${agent.token}`,
							"Content-Type": "application/json",
						},
						body: "{}",
					})
				).status,
			).toBe(401);
			await api().removeConnection({ id: conn.id });
		});

		it("routes real HTTP MCP traffic, enforces blocks, testTool and revocation", async () => {
			const fixture = await startFixture();
			const client = new Client({ name: "http-test-agent", version: "1" });
			try {
				const url = process.env.TEST_UPSTREAM_HOST
					? fixture.url.replace("127.0.0.1", process.env.TEST_UPSTREAM_HOST)
					: fixture.url;
				const conn = await api().addConnection({
					label: "HTTP fixture",
					url,
					transport: "http",
					headers: {},
				});
				const dev = await api().addDevice({ label: "HTTP device" });
				const agent = await api().addAgent({
					label: "HTTP agent",
					deviceId: dev.id,
					expiresInDays: 90,
				});
				await api().saveGrant({
					from: { agentId: agent.id, connectionId: conn.id, version: null },
					rules: fullRules(["delete_note"]),
				});
				await client.connect(
					new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
						requestInit: {
							headers: { Authorization: `Bearer ${agent.token}` },
						},
					}),
				);

				expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
					"search_catalog",
					"get_catalog_entry",
					"get_my_access",
					"http_fixture__read_docs",
					"http_fixture__write_note",
				]);
				for (const name of [
					"http_fixture__read_docs",
					alias(conn.id, "read_docs"),
				])
					expect(
						(await client.callTool({ name, arguments: {} })).content,
					).toEqual([
						{ type: "text", text: "read_docs: local fixture success" },
					]);
				await expect(
					client.callTool({ name: "http_fixture__delete_note", arguments: {} }),
				).rejects.toThrow();
				expect(fixture.calls()).toBe(2);

				const test = await api().testTool({
					agentId: agent.id,
					connectionId: conn.id,
					name: "read_docs",
					arguments: { text: "secret-payload" },
				});
				expect(test).toMatchObject({ isError: false, truncated: false });
				expect(JSON.stringify(await api().snapshot())).not.toContain(
					"secret-payload",
				);
				await expect(
					otherApi().agentCatalog({ agentId: agent.id, connectionId: conn.id }),
				).rejects.toThrow();

				await api().revokeAgent({ id: agent.id });
				await expect(client.listTools()).rejects.toThrow();
			} finally {
				await client.close();
				await fixture.close();
			}
		});

		it("streams nested agent interactions, subscriptions and modern multi-round HTTP", async () => {
			const setupInteractive = (
				name: string,
				opts?: ConstructorParameters<typeof Client>[1],
			) => {
				const c = new Client(
					{ name, version: "1" },
					{
						capabilities: {
							roots: {},
							sampling: {},
							elicitation: { form: {} },
						},
						...opts,
					},
				);
				c.setRequestHandler("roots/list", async () => ({
					roots: [{ uri: `file:///${name}` }],
				}));
				c.setRequestHandler("sampling/createMessage", async () => ({
					role: "assistant",
					model: "m",
					content: { type: "text", text: `${name}-sample` },
				}));
				c.setRequestHandler("elicitation/create", async () => ({
					action: "decline",
				}));
				return c;
			};

			const sess = await startSessionFixture();
			const c1 = setupInteractive("interactive-http");
			const updates: string[] = [];
			c1.setNotificationHandler("notifications/resources/updated", (n) => {
				updates.push(n.params.uri);
			});
			try {
				const conn = await api().addConnection({
					label: "Interactive HTTP",
					url: sess.url,
					transport: "http",
					headers: {},
				});
				const dev = await api().addDevice({ label: "Interactive dev" });
				const agent = await api().addAgent({
					label: "Interactive ag",
					deviceId: dev.id,
					expiresInDays: 90,
				});
				await api().saveGrant({
					from: { agentId: agent.id, connectionId: conn.id, version: null },
					rules: fullRules(),
				});
				const t1 = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
					requestInit: { headers: { Authorization: `Bearer ${agent.token}` } },
				});
				await c1.connect(t1);
				expect(t1.sessionId).toBeTruthy();
				expect(
					JSON.stringify(
						await c1.callTool({
							name: alias(conn.id, "interactive"),
							arguments: {},
						}),
					),
				).toContain("interactive-http-sample");
				const uri = `toolstile://${conn.id}/${Buffer.from("docs://one").toString("base64url")}`;
				await c1.subscribeResource({ uri });
				await sess.publish();
				await vi.waitFor(() => expect(updates).toEqual([uri]), {
					timeout: 2000,
				});
				await c1.unsubscribeResource({ uri });
				await api().revokeDevice({ id: dev.id });
			} finally {
				await c1.close();
				await sess.close();
			}

			const mod = modernFixture();
			const http = await serveFixture(mod.request);
			const c2 = setupInteractive("modern-http", {
				versionNegotiation: { mode: { pin: "2026-07-28" } },
			});
			try {
				const conn = await api().addConnection({
					label: "Modern HTTP",
					url: http.url,
					transport: "http",
					headers: {},
				});
				const dev = await api().addDevice({ label: "Modern dev" });
				const agent = await api().addAgent({
					label: "Modern ag",
					deviceId: dev.id,
					expiresInDays: 90,
				});
				await api().saveGrant({
					from: { agentId: agent.id, connectionId: conn.id, version: null },
					rules: fullRules(),
				});
				const t2 = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
					requestInit: { headers: { Authorization: `Bearer ${agent.token}` } },
				});
				await c2.connect(t2);
				expect(t2.sessionId).toBeUndefined();
				expect(
					JSON.stringify(
						await c2.callTool({
							name: alias(conn.id, "interactive"),
							arguments: {},
						}),
					),
				).toContain("modern-http-sample");
				expect(mod.starts()).toBe(1);
				await api().revokeAgent({ id: agent.id });
			} finally {
				await c2.close();
				await http.close();
			}
		});
	},
);
