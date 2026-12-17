import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apiClient, defined, signUpInvited } from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"agent OAuth PKCE and live revocation",
	() => {
		const base = process.env.TEST_BASE_URL ?? "";
		let runtime: typeof import("../apps/web/src/server/runtime");
		let cookie = "";

		beforeAll(async () => {
			runtime = await import("../apps/web/src/server/runtime");
			const signed = await signUpInvited(runtime.pool, base, {
				name: "OAuth test",
			});
			expect(signed.response.status).toBe(200);
			cookie = signed.cookie;
		});
		afterAll(async () => {
			await runtime?.pool.end();
		});

		const api = () => apiClient(base, cookie);
		const post = (
			path: string,
			body: unknown,
			hdrs: Record<string, string> = {},
		) =>
			fetch(`${base}${path}`, {
				method: "POST",
				headers: {
					cookie,
					Origin: base,
					"Content-Type": "application/json",
					...hdrs,
				},
				body: JSON.stringify(body),
			});
		const consentGet = (q: string, hdrs: Record<string, string> = {}) =>
			fetch(
				`${base}/api/agent-oauth?${new URLSearchParams({ oauth_query: q })}`,
				{
					headers: { cookie, ...hdrs },
				},
			);

		async function startOAuth(
			clientName: string | null = "Detected editor",
			extra: Record<string, string> = {},
			grants = ["authorization_code"],
		) {
			const reg = await post("/api/auth/oauth2/register", {
				...(clientName ? { client_name: clientName } : {}),
				redirect_uris: ["http://127.0.0.1:49150/callback"],
				token_endpoint_auth_method: "none",
				grant_types: grants,
				response_types: ["code"],
			});
			expect(reg.status).toBe(201);
			const client = await reg.json();
			const verifier = randomBytes(32).toString("base64url");
			const state = randomUUID();
			const params = new URLSearchParams({
				client_id: client.client_id,
				redirect_uri: "http://127.0.0.1:49150/callback",
				response_type: "code",
				code_challenge_method: "S256",
				code_challenge: createHash("sha256")
					.update(verifier)
					.digest("base64url"),
				state,
				scope: "mcp:access",
				resource: `${base}/mcp`,
				...extra,
			});
			const start = await fetch(`${base}/api/auth/oauth2/authorize?${params}`, {
				headers: { cookie, Accept: "text/html" },
				redirect: "manual",
			});
			expect([200, 302]).toContain(start.status);
			const url = new URL(
				start.headers.get("location") ?? (await start.json()).url,
				base,
			);
			return {
				clientId: client.client_id as string,
				verifier,
				state,
				url,
				query: url.search.slice(1),
			};
		}

		it("suggests unique labels with UA/platform detection and falls back to Agent", async () => {
			const { query } = await startOAuth();
			const dev = await api().addDevice({ label: "Mac · Chrome" });
			await api().addAgent({
				label: "Detected editor",
				deviceId: dev.id,
				expiresInDays: 90,
			});
			const res = await consentGet(query, {
				"sec-ch-ua-platform": '"macOS"',
				"user-agent": "Mozilla Chrome/140.0 Safari/537.36",
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect((await res.json()).suggested).toEqual({
				clientName: "Detected editor",
				agentLabel: "Detected editor (2)",
				deviceLabel: "Mac · Chrome (2)",
				deviceId: null,
			});
			for (const [headers, expected] of [
				[
					{
						"sec-ch-ua-platform": '"Windows"',
						"user-agent": "Chrome/140 Edg/140",
					},
					"Windows · Edge",
				],
				[
					{ "user-agent": "Mozilla/5.0 (iPhone) Version/18 Safari/604" },
					"iPhone · Safari",
				],
				[{ "user-agent": "" }, "Device"],
			] as [Record<string, string>, string][])
				expect(
					(await (await consentGet(query, headers)).json()).suggested
						.deviceLabel,
				).toBe(expected);
			expect(
				(await consentGet(query.replace("sig=", "sig=invalid"))).status,
			).toBe(400);
			const anon = await startOAuth(null);
			expect(
				(await (await consentGet(anon.query)).json()).suggested,
			).toMatchObject({ clientName: null, agentLabel: "Agent" });
		});

		it("binds browser cookie, supports remote device_name, newDevice, refusal, retry and cross-user isolation", async () => {
			const { query } = await startOAuth();
			const res = await post("/api/agent-oauth", { oauth_query: query });
			expect(res.status).toBe(200);
			const setCookie = res.headers.get("set-cookie") ?? "";
			expect(setCookie).toContain("toolstile-device=");
			expect(setCookie).toContain("HttpOnly");
			const binding = setCookie.split(";")[0] ?? "";
			const hdrs = { cookie: `${cookie}; ${binding}` };
			const devId = (await (await consentGet(query, hdrs)).json()).suggested
				.deviceId as string;
			expect(devId).toBeTypeOf("string");

			const stored = await runtime.pool.query(
				'select "browserKeyHash" from devices where id=$1',
				[devId],
			);
			expect(stored.rows[0].browserKeyHash).toBe(
				createHash("sha256")
					.update(binding.slice(binding.indexOf("=") + 1))
					.digest("hex"),
			);

			// Cross-user isolation
			const other = await signUpInvited(runtime.pool, base, { name: "Other" });
			expect(
				(
					await (
						await consentGet(query, { cookie: `${other.cookie}; ${binding}` })
					).json()
				).suggested.deviceId,
			).toBeNull();
			expect(
				(
					await post(
						"/api/agent-oauth",
						{ oauth_query: query, deviceId: devId },
						{ cookie: `${other.cookie}; ${binding}` },
					)
				).status,
			).toBe(400);

			// Validation & CSRF
			const { query: badQuery } = await startOAuth();
			for (const body of [
				{ deviceId: randomUUID() },
				{ deviceLabel: "x".repeat(101) },
			])
				expect(
					(await post("/api/agent-oauth", { oauth_query: badQuery, ...body }))
						.status,
				).toBe(400);
			expect(
				(
					await post(
						"/api/agent-oauth",
						{ oauth_query: query },
						{ origin: "https://other.invalid" },
					)
				).status,
			).toBe(403);

			// Remote device_name & refusal
			const remoteName = `Mac mini ${randomUUID().slice(0, 8)}`;
			const remote = await startOAuth("Remote editor", {
				device_name: ` ${remoteName}\u0007 `,
			});
			expect(
				(await (await consentGet(remote.query, hdrs)).json()).suggested,
			).toMatchObject({ deviceLabel: remoteName, deviceId: null });
			expect(
				(
					await post("/api/agent-oauth", {
						oauth_query: remote.query,
						newDevice: true,
						agentLabel: "Declined",
						deviceLabel: remoteName,
					})
				).status,
			).toBe(200);
			const cont = await post("/api/auth/oauth2/continue", {
				oauth_query: remote.query,
				postLogin: true,
			});
			const consentQ = new URL((await cont.json()).url, base).search.slice(1);
			const refused = await post("/api/auth/oauth2/consent", {
				oauth_query: consentQ,
				accept: false,
			});
			const cb = new URL((await refused.json()).url);
			expect(cb.searchParams.get("error")).toBe("access_denied");
			expect(cb.searchParams.get("state")).toBe(remote.state);

			// Revoke cleans device & invalidates binding
			await api().revokeDevice({ id: devId });
			expect(
				(await (await consentGet(query, hdrs)).json()).suggested.deviceId,
			).toBeNull();
		});

		it("discovers RFC 9728 metadata and enforces 401 bearer challenge", async () => {
			expect(
				(
					await (
						await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)
					).json()
				).resource,
			).toBe(`${base}/mcp`);
			expect(
				(await fetch(`${base}/.well-known/oauth-protected-resource`)).status,
			).toBe(404);
			expect(
				(
					await (
						await fetch(
							`${base}/.well-known/oauth-authorization-server/api/auth`,
						)
					).json()
				).issuer,
			).toBe(`${base}/api/auth`);
			const res = await fetch(`${base}/mcp`, {
				method: "POST",
				body: "{}",
				headers: { "Content-Type": "application/json" },
			});
			expect(res.status).toBe(401);
			expect(res.headers.get("www-authenticate")).toContain(
				`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
			);
		});

		it.each(["agent", "device"])(
			"completes PKCE, refresh rotation and live revocation on %s deletion",
			async (kind) => {
				const flow = await startOAuth(
					"PKCE integration",
					{ scope: "openid offline_access mcp:access" },
					["authorization_code", "refresh_token"],
				);
				expect(flow.url.pathname).toBe("/authorize-agent");
				const label = `OAuth agent ${randomUUID()}`;
				expect(
					(
						await post("/api/agent-oauth", {
							oauth_query: flow.query,
							agentLabel: label,
							deviceLabel: "OAuth fixture",
						})
					).status,
				).toBe(200);
				const cont = await post("/api/auth/oauth2/continue", {
					oauth_query: flow.query,
					postLogin: true,
				});
				const consentUrl = new URL((await cont.json()).url, base);
				expect(consentUrl.pathname).toBe("/consent-agent");
				const consent = await post("/api/auth/oauth2/consent", {
					oauth_query: consentUrl.search.slice(1),
					accept: true,
				});
				const callback = new URL((await consent.json()).url);
				const exchange = (body: Record<string, string>) =>
					fetch(`${base}/api/auth/oauth2/token`, {
						method: "POST",
						headers: { "Content-Type": "application/x-www-form-urlencoded" },
						body: new URLSearchParams({ client_id: flow.clientId, ...body }),
					});
				const tokRes = await exchange({
					grant_type: "authorization_code",
					code: defined(callback.searchParams.get("code")),
					code_verifier: flow.verifier,
					redirect_uri: callback.origin + callback.pathname,
					resource: `${base}/mcp`,
				});
				expect(tokRes.status).toBe(200);
				const tokens = await tokRes.json();
				const claims = JSON.parse(
					Buffer.from(
						tokens.access_token.split(".")[1],
						"base64url",
					).toString(),
				);
				expect([claims.aud].flat()).toContain(`${base}/mcp`);

				const mcp = new Client({ name: "oauth-test", version: "1" });
				await mcp.connect(
					new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
						requestInit: {
							headers: { Authorization: `Bearer ${tokens.access_token}` },
						},
					}),
				);
				expect((await mcp.listTools()).tools.map((t) => t.name)).toEqual([
					"search_catalog",
					"get_catalog_entry",
					"get_my_access",
				]);

				const refreshed = await (
					await exchange({
						grant_type: "refresh_token",
						refresh_token: tokens.refresh_token,
						resource: `${base}/mcp`,
					})
				).json();
				expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);

				const agent = defined(
					(await api().snapshot()).agents.find((a) => a.label === label),
				);
				if (kind === "agent") await api().revokeAgent({ id: agent.id });
				else await api().revokeDevice({ id: agent.deviceId });
				await expect(mcp.listTools()).rejects.toThrow();
				await mcp.close();

				for (const table of [
					"oauthAccessToken",
					"oauthRefreshToken",
					"oauthConsent",
					"oauth_flow_selection",
				])
					expect(
						(
							await runtime.pool.query(
								`select id from "${table}" where "referenceId"=$1`,
								[claims.toolstile_authorization],
							)
						).rows,
					).toEqual([]);
				expect(
					(
						await fetch(`${base}/mcp`, {
							method: "POST",
							headers: {
								Authorization: `Bearer ${refreshed.access_token}`,
								"Content-Type": "application/json",
							},
							body: "{}",
						})
					).status,
				).toBe(403);
				expect(
					(
						await exchange({
							grant_type: "refresh_token",
							refresh_token: refreshed.refresh_token,
							resource: `${base}/mcp`,
						})
					).ok,
				).toBe(false);
			},
		);
	},
);
