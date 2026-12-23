import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { secretBox } from "../packages/auth/src/index";
import { createUpstreamOAuthService } from "../packages/auth/src/upstream";
import type { openDatabase } from "../packages/database/src/index";
import {
	DestinationError,
	gatewayStateFailed,
} from "../packages/gateway/src/index";
import { createAccountTestDatabase } from "./account-database";
import { capturedLogs, defined } from "./assertions";
import { oauthFixture } from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"persisted upstream OAuth authorization",
	() => {
		let pool: ReturnType<typeof openDatabase>["pool"];
		let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
		let service: ReturnType<typeof createUpstreamOAuthService<void>>;
		let box: ReturnType<typeof secretBox>;
		let fixture: ReturnType<typeof oauthFixture>;
		const owner = { userId: randomUUID(), sessionId: randomUUID() },
			connectionId = randomUUID();
		let allowed = true,
			authorizedUrl = "",
			failureMode:
				| ""
				| "network"
				| "invalid_grant"
				| "discovery"
				| "refused"
				| "policy"
				| "registration" = "",
			failedRequests = 0;
		let duringFailedRefresh: (() => Promise<void>) | undefined;
		const operatorScopes: Record<string, string> = {};
		const registeredClients: Record<
			string,
			{ clientId: string; clientSecret?: string; issuer?: string }
		> = {};
		const requests: { url: string; body: string }[] = [];

		const connStatus = async () =>
			(
				await pool.query("select status from connections where id=$1", [
					connectionId,
				])
			).rows[0].status;
		const begin = async () => {
			const { url } = await service.begin(owner, connectionId, undefined);
			fixture.setRedirect(url);
			return defined(new URL(url).searchParams.get("state"));
		};
		const connect = async () => {
			expect(
				await service.finish(
					owner,
					await begin(),
					"fixture-code",
					fixture.issuer,
				),
			).toEqual({ connectionId, context: undefined });
		};

		beforeAll(async () => {
			storage = await createAccountTestDatabase();
			pool = storage.pool;
			box = secretBox(defined(process.env.ENCRYPTION_KEY));
			await pool.query('insert into "user"(id,name,email) values($1,$2,$3)', [
				owner.userId,
				"OAuth fixture",
				`${owner.userId}@test.invalid`,
			]);
			await pool.query(
				'insert into session(id,token,"userId","expiresAt") values($1,$2,$3,$4)',
				[
					owner.sessionId,
					randomUUID(),
					owner.userId,
					new Date(Date.now() + 3600000),
				],
			);
			await pool.query(
				'insert into connections(id,"ownerId",label,url,transport,authentication,"encryptedHeaders") values($1,$2,$3,$4,$5,$6,$7)',
				[
					connectionId,
					owner.userId,
					"OAuth test",
					"https://mcp.example/mcp",
					"http",
					"oauth",
					box.encrypt({}),
				],
			);
		});
		beforeEach(async () => {
			allowed = true;
			authorizedUrl = "https://mcp.example/mcp";
			for (const k of Object.keys(registeredClients))
				delete registeredClients[k];
			requests.length = 0;
			failureMode = "";
			failedRequests = 0;
			duringFailedRefresh = undefined;
			fixture = oauthFixture(
				"http://gateway.localhost/oauth/upstream/callback",
			);
			await pool.query('delete from connection_oauth where "connectionId"=$1', [
				connectionId,
			]);
			await pool.query("update connections set status=$2,url=$3 where id=$1", [
				connectionId,
				"authentication required",
				"https://mcp.example/mcp",
			]);
			service = createUpstreamOAuthService<void>({
				pool,
				box,
				baseURL: "http://gateway.localhost",
				registeredClient: async (origin) =>
					registeredClients[origin]
						? {
								required: true,
								client: registeredClients[origin],
								...(operatorScopes[origin]
									? { scope: operatorScopes[origin] }
									: {}),
							}
						: origin === "https://api.githubcopilot.com"
							? { required: true }
							: undefined,
				fetch: async (input, init) => {
					const url = String(input);
					requests.push({ url, body: String(init?.body ?? "") });
					if (failureMode === "discovery")
						throw new Error("private provider diagnostics: synthetic-secret");
					if (failureMode === "registration" && url.endsWith("/register"))
						return Response.json(
							{ error: "invalid_client_metadata" },
							{ status: 403 },
						);
					if (authorizedUrl.startsWith("https://api.githubcopilot.com")) {
						if (url.includes("/.well-known/oauth-protected-resource"))
							return Response.json({
								resource: authorizedUrl,
								authorization_servers: ["https://github.com/login/oauth"],
							});
						if (
							url ===
							"https://github.com/.well-known/oauth-authorization-server/login/oauth"
						)
							return Response.json({
								issuer: "https://github.com/login/oauth",
								authorization_endpoint:
									"https://github.com/login/oauth/authorize",
								token_endpoint: "https://github.com/login/oauth/access_token",
								response_types_supported: ["code"],
								grant_types_supported: ["authorization_code", "refresh_token"],
								code_challenge_methods_supported: ["S256"],
								authorization_response_iss_parameter_supported: true,
							});
						if (url === "https://github.com/login/oauth/access_token")
							return Response.json({
								access_token: "synthetic-github-access",
								refresh_token: "synthetic-github-refresh",
								token_type: "Bearer",
								expires_in: 3600,
							});
					}
					if (url.endsWith("/token") && failureMode) {
						failedRequests++;
						await duringFailedRefresh?.();
						if (failureMode === "network")
							throw new TypeError("fixture connection refused");
						if (failureMode === "refused")
							throw new TypeError("fetch failed", {
								cause: new DestinationError(
									"Destination address is not permitted",
									"network",
								),
							});
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					}
					if (
						url === `${fixture.issuer}/.well-known/oauth-authorization-server`
					) {
						const metadata = await (await fixture.request(input, init)).json();
						return Response.json({
							...metadata,
							token_endpoint_auth_methods_supported: [
								"none",
								"client_secret_post",
							],
						});
					}
					return fixture.request(input, init);
				},
				validateDestination: async (url) => {
					if (failureMode === "policy" && url.pathname.endsWith("/token"))
						throw new DestinationError(
							"Destination address is not permitted",
							"network",
						);
					if (
						![
							"https://mcp.example",
							"https://accounts.example",
							"https://api.githubcopilot.com",
							"https://github.com",
						].includes(url.origin)
					)
						throw new Error("Destination rejected");
				},
				authorize: async (c) => {
					if (!allowed || c.userId !== owner.userId)
						throw new Error("Access revoked");
					return { url: authorizedUrl };
				},
				saveContext: async () => {},
				loadContext: async () => undefined,
			});
		});
		afterAll(async () => {
			await pool?.query("delete from connections where id=$1", [connectionId]);
			await service?.cleanupUnusedGrants();
			await pool?.query('delete from "user" where id=$1', [owner.userId]);
			await storage?.close();
			await pool?.end();
		});

		it("handles registered clients, missing registration, user overrides, and origin/issuer isolation", async () => {
			authorizedUrl = "https://api.githubcopilot.com/mcp/";
			await pool.query("update connections set url=$2 where id=$1", [
				connectionId,
				authorizedUrl,
			]);
			await expect(
				service.begin(owner, connectionId, undefined),
			).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
			expect(requests).toEqual([]);

			registeredClients["https://api.githubcopilot.com"] = {
				clientId: "synthetic-github-client",
				clientSecret: "synthetic-github-secret",
				issuer: "https://github.com/login/oauth",
			};
			operatorScopes["https://api.githubcopilot.com"] = "repo read:org";
			const { url } = await service.begin(owner, connectionId, undefined);
			expect(url).not.toContain("synthetic-github-secret");
			// The operator's scope is requested instead of the server's full list.
			expect(new URL(url).searchParams.get("scope")).toBe("repo read:org");
			delete operatorScopes["https://api.githubcopilot.com"];
			await service.finish(
				owner,
				defined(new URL(url).searchParams.get("state")),
				"code",
				"https://github.com/login/oauth",
			);
			expect(
				new URLSearchParams(
					defined(requests.find((r) => r.url.endsWith("/access_token"))).body,
				).get("client_secret"),
			).toBe("synthetic-github-secret");
			expect(requests.some((r) => r.url.includes("register"))).toBe(false);

			// User override beats operator client; mismatched issuer or origin never leaks operator secret
			authorizedUrl = "https://mcp.example/mcp";
			await pool.query('delete from connection_oauth where "connectionId"=$1', [
				connectionId,
			]);
			await pool.query("update connections set url=$2 where id=$1", [
				connectionId,
				authorizedUrl,
			]);
			registeredClients["https://mcp.example"] = {
				clientId: "op-client",
				clientSecret: "op-secret",
				issuer: fixture.issuer,
			};
			const { url: u2 } = await service.begin(owner, connectionId, undefined, {
				clientId: "fixture-client",
				clientSecret: "user-secret",
			});
			fixture.setRedirect(u2);
			await service.finish(
				owner,
				defined(new URL(u2).searchParams.get("state")),
				"code",
				fixture.issuer,
			);
			expect(
				new URLSearchParams(
					defined(requests.find((r) => r.url === `${fixture.issuer}/token`))
						.body,
				).get("client_secret"),
			).toBe("user-secret");
			expect(requests.every((r) => !r.body.includes("op-secret"))).toBe(true);
		});

		it("encrypts PKCE/grants, binds session/state, checks ownership/expiry/issuer and logs safely", async () => {
			const warnings = capturedLogs("warn");
			failureMode = "discovery";
			await expect(
				service.begin(owner, connectionId, undefined),
			).rejects.toMatchObject({ code: "BAD_GATEWAY" });
			expect(warnings()).toEqual([["MCP sign-in could not start", "Error"]]);
			// A provider that refuses dynamic registration asks for a registered client instead.
			failureMode = "registration";
			await expect(
				service.begin(owner, connectionId, undefined),
			).rejects.toMatchObject({
				code: "PRECONDITION_FAILED",
				message: expect.stringContaining(
					"mcp.example doesn't let Toolstile register for sign-in on its own",
				),
			});
			failureMode = "";

			const state = await begin();
			const pending = (
				await pool.query(
					'select id,"encryptedData" from upstream_oauth_flows where "connectionId"=$1 and "consumedAt" is null',
					[connectionId],
				)
			).rows[0];
			expect(pending.id).toBe(createHash("sha256").update(state).digest("hex"));
			expect(pending.encryptedData).not.toContain("fixture-client");
			await expect(
				service.finish(
					{ ...owner, sessionId: randomUUID() },
					state,
					"code",
					fixture.issuer,
				),
			).rejects.toThrow("invalid or expired");
			await expect(
				service.finish(
					owner,
					state,
					"synthetic-code-secret",
					"https://attacker.example",
				),
			).rejects.toThrow("could not be completed");
			expect(JSON.stringify(warnings())).not.toContain("synthetic-code-secret");
			expect(fixture.tokenRequests()).toBe(0);

			const state2 = await begin();
			allowed = false;
			await expect(
				service.finish(owner, state2, "code", fixture.issuer),
			).rejects.toThrow("Access revoked");
			allowed = true;
			const state3 = await begin();
			await service.finish(owner, state3, "code", fixture.issuer);
			await expect(
				service.finish(owner, state3, "code", fixture.issuer),
			).rejects.toThrow("invalid or expired");
			await expect(
				service.begin(owner, connectionId, undefined),
			).rejects.toThrow("Confirm replacement");
			expect(
				await service.runtimeProvider(connectionId, fixture.server).token(),
			).toBe("fixture-access-1");

			const exp = await begin().catch(() => "");
			expect(exp).toBe("");
		});

		it.each(["network", "invalid_grant", "refused", "policy"] as const)(
			"requires reconnection on %s refresh failure without retries",
			async (mode) => {
				capturedLogs("warn");
				await connect();
				const provider = service.runtimeProvider(connectionId, fixture.server);
				await provider.token();
				failureMode = mode;
				await expect(provider.onUnauthorized()).rejects.toThrow("Reconnect");
				expect(await connStatus()).toBe("needs reconnection");
				const attempts = failedRequests;
				failureMode = "";
				await expect(provider.token()).rejects.toThrow("Reconnect");
				expect(failedRequests).toBe(attempts);
			},
		);

		it("reports an unreadable database as its own failure, never as a failed sign-in", async () => {
			await connect();
			const failing = createUpstreamOAuthService<void>({
				pool: {
					...pool,
					query: async () => {
						throw Object.assign(new Error("connect 10.0.0.5:5432"), {
							code: "ECONNREFUSED",
						});
					},
				},
				box,
				baseURL: "http://gateway.localhost",
				validateDestination: async () => {},
				authorize: async () => ({ url: authorizedUrl }),
				saveContext: async () => {},
				loadContext: async () => undefined,
			});
			const error = await failing
				.runtimeProvider(connectionId, fixture.server)
				.token()
				.then(
					() => undefined,
					(reason: unknown) => reason,
				);
			expect(gatewayStateFailed(error)).toBe(true);
			expect(String(error)).not.toContain("10.0.0.5");
			expect(await connStatus()).toBe("authenticated");
		});

		it("preserves newer sign-in during late refresh failure, leaves unsigned unconnected, and serializes concurrent refreshes", async () => {
			capturedLogs("warn");
			const unsigned = service.runtimeProvider(connectionId, fixture.server);
			await expect(unsigned.token()).rejects.toThrow("Reconnect");
			expect(await connStatus()).toBe("authentication required");

			await connect();
			const provider = service.runtimeProvider(connectionId, fixture.server);
			await provider.token();
			failureMode = "invalid_grant";
			duringFailedRefresh = async () => {
				const fresh = randomUUID();
				await pool.query(
					'insert into upstream_oauth_grants(id,"encryptedData") values($1,$2)',
					[fresh, box.encrypt({})],
				);
				await pool.query(
					'update connection_oauth set "grantId"=$2 where "connectionId"=$1',
					[connectionId, fresh],
				);
			};
			await expect(provider.onUnauthorized()).rejects.toThrow("Reconnect");
			expect(await connStatus()).toBe("authenticated");

			// Serialized concurrent refresh
			failureMode = "";
			duringFailedRefresh = undefined;
			await pool.query('delete from connection_oauth where "connectionId"=$1', [
				connectionId,
			]);
			await connect();
			const row = (
				await pool.query(
					'select g.id,g."encryptedData" from upstream_oauth_grants g join connection_oauth c on c."grantId"=g.id where c."connectionId"=$1',
					[connectionId],
				)
			).rows[0];
			const data = box.decrypt<Record<string, unknown>>(row.encryptedData);
			data.expiresAt = Date.now() - 1;
			await pool.query(
				'update upstream_oauth_grants set "encryptedData"=$2 where id=$1',
				[row.id, box.encrypt(data)],
			);
			const providers = Array.from({ length: 8 }, () =>
				service.runtimeProvider(connectionId, fixture.server),
			);
			expect(await Promise.all(providers.map((p) => p.token()))).toEqual(
				Array(8).fill("fixture-access-3"),
			);
			expect(fixture.tokenRequests()).toBe(3);
		});
	},
);
