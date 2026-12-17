import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createORPCClient,
	type RouterClient,
	RPCHandler,
	RPCLink,
} from "../apps/web/test-support/setup-rpc";
import bundledCatalog from "../packages/api/catalog/v1.json" with { type: "json" };
import { parseCatalog } from "../packages/api/src/catalog-source";
import { createConnectorService } from "../packages/api/src/connector-server";
import { secretBox } from "../packages/auth/src/index";
import { withConnectorRequest } from "../packages/database/src/connector-catalog";
import { migrateDatabase } from "../packages/database/src/index";
import { createAccountTestDatabase } from "./account-database";
import { capturedLogs, defined } from "./assertions";
import { serveFixture, startFixture } from "./helpers";

const dns = vi.hoisted(() => ({
	host: "replay.toolstile.test",
	down: false,
	lookups: 0,
}));
const unresolved = (h: string) =>
	Object.assign(new Error(`getaddrinfo ENOTFOUND ${h}`), { code: "ENOTFOUND" });
vi.mock("node:dns/promises", async (orig) => {
	const actual = await orig<typeof import("node:dns/promises")>();
	const lookup = (async (h: string, o: never) => {
		if (h !== dns.host) return actual.lookup(h, o);
		dns.lookups++;
		if (dns.down) throw unresolved(h);
		return [{ address: "127.0.0.1", family: 4 }];
	}) as typeof actual.lookup;
	return { ...actual, default: { ...actual, lookup }, lookup };
});
vi.mock("node:dns", async (orig) => {
	const actual = await orig<typeof import("node:dns")>();
	const lookup = ((
		h: string,
		o: never,
		cb: (e: Error | null, a?: unknown) => void,
	) => {
		if (h !== dns.host) return actual.lookup(h, o, cb);
		dns.lookups++;
		if (dns.down) cb(unresolved(h));
		else cb(null, [{ address: "127.0.0.1", family: 4 }]);
	}) as typeof actual.lookup;
	return { ...actual, default: { ...actual, lookup }, lookup };
});

async function pathServer(status: (path: string) => number) {
	const mcp = await startFixture();
	const paths: string[] = [];
	const http = await serveFixture(async (input, init) => {
		const req = new Request(input, init);
		const url = new URL(req.url);
		paths.push(`${url.pathname}${url.search}`);
		const code = status(url.pathname);
		if (code) return new Response(null, { status: code });
		const headers = new Headers(req.headers);
		for (const h of [
			"host",
			"connection",
			"transfer-encoding",
			"content-length",
		])
			headers.delete(h);
		return fetch(mcp.url, {
			method: req.method,
			headers,
			...(req.method !== "GET" && req.method !== "HEAD"
				? { body: await req.arrayBuffer() }
				: {}),
		});
	});
	return {
		origin: `http://127.0.0.1:${http.port}`,
		paths,
		close: async () => {
			await http.close();
			await mcp.close();
		},
	};
}

describe.skipIf(!process.env.DATABASE_URL)(
	"connector catalog PostgreSQL + runtime + typed HTTP",
	() => {
		let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
		let runtime: typeof import("../apps/web/src/server/runtime");
		const owner = randomUUID(),
			other = randomUUID();
		const actor = { userId: owner, scopeId: owner };
		const bundled = defined(parseCatalog(bundledCatalog)).entries;
		const seed = defined(
			bundled.find((e) => !e.fields.length && e.authMethods.includes("bearer")),
		);
		let fixture: Awaited<ReturnType<typeof startFixture>>;
		let api: RouterClient<
			typeof import("../apps/web/src/server/runtime").instanceRouter
		>;

		beforeAll(async () => {
			fixture = await startFixture();
			storage = await createAccountTestDatabase();
			await migrateDatabase(storage.db, {
				migrationsFolder: "apps/web/postgres-migrations",
			});
			vi.stubEnv("DATABASE_URL", storage.url);
			vi.stubEnv("BETTER_AUTH_URL", "http://localhost:4310");
			vi.stubEnv("BETTER_AUTH_SECRET", "a".repeat(64));
			vi.stubEnv("ENCRYPTION_KEY", "b".repeat(64));
			vi.stubEnv("TOOLSTILE_CATALOG_FETCH", "off");
			runtime = await import("../apps/web/src/server/runtime");
			for (const id of [owner, other])
				await storage.pool.query(
					'insert into "user"(id,name,email) values($1,$1,$2)',
					[id, `${id}@test.invalid`],
				);
			const handler = new RPCHandler<{
				actor: typeof actor;
				services: typeof runtime.services;
			}>(runtime.instanceRouter);
			api = createORPCClient(
				new RPCLink({
					url: "http://localhost/api/rpc",
					fetch: async (input, init) =>
						(
							await handler.handle(new Request(input, init), {
								prefix: "/api/rpc",
								context: { actor, services: runtime.services },
							})
						).response ?? new Response(null, { status: 404 }),
				}),
			);
		});
		afterAll(async () => {
			await fixture?.close().catch(() => {});
			await runtime?.pool.end();
			await storage?.close();
			vi.unstubAllEnvs();
		});

		it("serves catalog, inventory, starters and previews without persisting", async () => {
			capturedLogs("warn");
			expect(
				(
					await storage.pool.query(
						"select tablename from pg_tables where schemaname='public' and tablename in ('connector_catalog','connector_catalog_versions','connector_catalog_inventory')",
					)
				).rows,
			).toEqual([]);
			const entries = await api.connectorCatalog();
			expect(entries.map((e) => e.slug)).toEqual(bundled.map((e) => e.slug));
			expect(JSON.stringify(entries)).not.toMatch(
				/registeredClient|toolSnapshot/,
			);
			const withSnap = defined(bundled.find((e) => e.toolSnapshot));
			expect(
				await api.connectorInventory({ connectorId: withSnap.slug }),
			).toEqual(withSnap.toolSnapshot);

			const withStarters = defined(bundled.find((e) => e.starters));
			expect(
				await api.connectorStarters({ url: withStarters.endpoint }),
			).toEqual(withStarters.starters);
			expect(
				await api.connectorStarters({
					connectorId: withStarters.slug,
					url: "https://unrelated.example.test/mcp",
				}),
			).toEqual([]);

			const denied = createConnectorService({
				source: {
					read: async () => ({
						origin: "snapshot",
						generatedAt: "",
						entries: [],
					}),
				},
				key: "k",
				authorize: async () => {
					throw new Error("denied");
				},
				preview: async () => {
					throw new Error("no");
				},
				create: async () => {
					throw new Error("no");
				},
			});
			await expect(denied.catalog(actor)).rejects.toThrow("denied");
			expect(await api.previewConnection({ url: fixture.url })).toEqual({
				url: fixture.url,
				transport: "http",
				authentication: "headers",
				status: "reachable",
			});
			const srv = await pathServer((p) => (p === "/mcp" ? 0 : 404));
			try {
				expect((await api.previewConnection({ url: srv.origin })).url).toBe(
					`${srv.origin}/mcp`,
				);
			} finally {
				await srv.close();
			}
			expect(
				(
					await storage.pool.query(
						'select count(*) n from connections where "ownerId"=$1',
						[owner],
					)
				).rows[0].n,
			).toBe(0);
		});

		it("probes exact confirmed URL, deduplicates concurrent creates, enforces conflicts and encrypts headers", async () => {
			capturedLogs("warn");
			const missing = await pathServer(() => 404);
			try {
				await expect(
					api.connectConnector({
						requestId: randomUUID(),
						url: `${missing.origin}/custom?b=2&a=1`,
						transport: "http",
						authentication: "headers",
					}),
				).rejects.toMatchObject({ code: "BAD_GATEWAY" });
				expect(new Set(missing.paths)).toEqual(new Set(["/custom?b=2&a=1"]));
			} finally {
				await missing.close();
			}

			const req = {
				requestId: randomUUID(),
				url: fixture.url,
				authentication: "headers" as const,
				transport: "http" as const,
				headers: { Authorization: "Bearer catalog-synthetic-token" },
				label: "Fixture",
				suggestionId: seed.slug,
			};
			await expect(
				api.connectConnector({ ...req, transport: "sse" }),
			).rejects.toMatchObject({ code: "BAD_GATEWAY" });
			const results = await Promise.all(
				Array.from({ length: 6 }, () => api.connectConnector(req)),
			);
			expect(new Set(results.map((r) => r.id)).size).toBe(1);
			const row = (
				await storage.pool.query(
					'select * from connections where "ownerId"=$1',
					[owner],
				)
			).rows[0];
			expect(row.connectorId).toBeNull();
			expect(secretBox("b".repeat(64)).decrypt(row.encryptedHeaders)).toEqual({
				Authorization: "Bearer catalog-synthetic-token",
			});
			expect(JSON.stringify(await api.snapshot())).not.toContain(
				"catalog-synthetic-token",
			);
			expect(
				(
					await api.connectConnector({
						...req,
						suggestionId: undefined,
						label: "Renamed",
					})
				).id,
			).toBe(row.id);
			for (const changed of [
				{ headers: { Authorization: "Bearer other" } },
				{ url: `${fixture.url}?x=1` },
				{ authentication: "oauth" as const },
			])
				await expect(
					api.connectConnector({ ...req, ...changed }),
				).rejects.toMatchObject({ code: "CONFLICT" });
			expect(
				(await runtime.services.snapshot({ userId: other, scopeId: other }))
					.connections,
			).toHaveLength(0);
			await runtime.services.removeConnection(actor, row.id);
			await expect(api.connectConnector(req)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		});

		it("replays created connections before DNS/network/policy checks and rolls back failed transactions", async () => {
			capturedLogs("warn");
			const srv = await pathServer(() => 0);
			const port = new URL(srv.origin).port;
			const req = {
				requestId: randomUUID(),
				url: `http://${dns.host}:${port}/mcp`,
				transport: "http" as const,
				authentication: "headers" as const,
				headers: { Authorization: "Bearer replay-token" },
			};
			try {
				const created = await api.connectConnector(req);
				const seen = { paths: srv.paths.length, lookups: dns.lookups };
				dns.down = true;
				expect(await api.connectConnector(req)).toEqual(created);
				await expect(
					api.connectConnector({
						...req,
						headers: { Authorization: "Bearer diff" },
					}),
				).rejects.toMatchObject({ code: "CONFLICT" });
				expect({ paths: srv.paths.length, lookups: dns.lookups }).toEqual(seen);
				await expect(
					api.connectConnector({ ...req, requestId: randomUUID() }),
				).rejects.toThrow();
				await runtime.services.removeConnection(actor, created.id);
			} finally {
				dns.down = false;
				await srv.close();
			}

			// Transaction rollback + deduplication
			const txReq = { requestId: randomUUID(), fingerprint: "fixture" };
			let createdCount = 0;
			await expect(
				storage.db.transaction((tx) =>
					withConnectorRequest(
						tx,
						{ ownerId: owner, scopeId: owner },
						txReq,
						async () => {
							createdCount++;
							throw new Error("rollback");
						},
						async () => true,
					),
				),
			).rejects.toThrow("rollback");
			const run = () =>
				storage.db.transaction((tx) =>
					withConnectorRequest(
						tx,
						{ ownerId: owner, scopeId: owner },
						txReq,
						async () => ({ id: String(++createdCount) }),
						async () => true,
					),
				);
			expect(await run()).toEqual(await run());
			expect(createdCount).toBe(2);
		});
	},
);
