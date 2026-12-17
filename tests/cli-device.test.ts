import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defined, signUpInvited } from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"CLI device sign-in and CLI endpoints",
	() => {
		const base = process.env.TEST_BASE_URL ?? "";
		const json = { "Content-Type": "application/json" };
		let runtime: typeof import("../apps/web/src/server/runtime");

		beforeAll(async () => {
			runtime = await import("../apps/web/src/server/runtime");
		});
		afterAll(async () => {
			await runtime?.pool.end();
		});

		const auth = (path: string, init: RequestInit = {}) =>
			fetch(`${base}/api/auth${path}`, {
				...init,
				headers: { ...json, origin: base, ...init.headers },
			});
		const cli = (path: string, token: string, init: RequestInit = {}) =>
			fetch(`${base}/api/cli${path}`, {
				...init,
				headers: { ...json, authorization: `Bearer ${token}`, ...init.headers },
			});

		async function person() {
			const signed = await signUpInvited(runtime.pool, base, {
				name: "CLI user",
			});
			expect(signed.response.status).toBe(200);
			const {
				rows: [u],
			} = await runtime.pool.query<{ id: string }>(
				'select id from "user" where email=$1',
				[signed.email],
			);
			return { email: defined(signed.email), cookie: signed.cookie, id: u.id };
		}
		type Person = Awaited<ReturnType<typeof person>>;

		async function deviceCode() {
			const res = await auth("/device/code", {
				method: "POST",
				body: JSON.stringify({ client_id: "toolstile-cli" }),
			});
			expect(res.status).toBe(200);
			return (await res.json()) as {
				device_code: string;
				user_code: string;
				verification_uri_complete: string;
			};
		}
		const page = (
			path: string,
			body: Record<string, unknown>,
			as?: Person,
			origin = base,
		) =>
			fetch(`${base}/api/cli${path}`, {
				method: "POST",
				headers: { ...json, origin, ...(as ? { cookie: as.cookie } : {}) },
				body: JSON.stringify(as ? { accountId: as.id, ...body } : body),
			});
		const lookUp = (c: { user_code: string }, as: Person) =>
			page("/lookup", { userCode: c.user_code }, as);
		const deny = (c: { user_code: string }, as: Person) =>
			page("/deny", { userCode: c.user_code }, as);
		const approve = (
			c: { user_code: string },
			as: Person,
			deviceName = "build-box",
			origin = base,
		) => page("/approve", { userCode: c.user_code, deviceName }, as, origin);
		async function poll(c: { device_code: string }) {
			await runtime.pool.query(
				'update device_code set "lastPolledAt"=null where "deviceCode"=$1',
				[c.device_code],
			);
			return (await (
				await auth("/device/token", {
					method: "POST",
					body: JSON.stringify({
						grant_type: "urn:ietf:params:oauth:grant-type:device_code",
						device_code: c.device_code,
						client_id: "toolstile-cli",
					}),
				})
			).json()) as { access_token?: string; error?: string };
		}
		async function signIn(as: Person, deviceName = "build-box") {
			const c = await deviceCode();
			expect((await (await lookUp(c, as)).json()).status).toBe("pending");
			expect((await approve(c, as, deviceName)).status).toBe(200);
			return defined((await poll(c)).access_token);
		}

		it("signs in via device code, manages devices/agents, enforces token scope and signs out", async () => {
			const owner = await person();
			const code = await deviceCode();
			expect(code.verification_uri_complete).toBe(
				`${base}/auth/device?user_code=${code.user_code}`,
			);
			expect((await poll(code)).error).toBe("authorization_pending");
			expect((await (await lookUp(code, owner)).json()).status).toBe("pending");
			expect(
				(
					await auth("/device/approve", {
						method: "POST",
						headers: { cookie: owner.cookie },
						body: JSON.stringify({ userCode: code.user_code }),
					})
				).status,
			).toBe(404);

			const approved = await approve(code, owner, "token-box");
			expect(approved.status).toBe(200);
			const token = defined((await poll(code)).access_token);

			const account = await (await cli("/account", token)).json();
			expect(account).toMatchObject({
				email: owner.email,
				edition: "self-hosted",
				mcpUrl: `${base}/mcp`,
				device: { label: "token-box" },
			});

			// CLI token only works on /api/cli, not browser auth/RPC
			expect(
				await (
					await auth("/get-session", {
						headers: { authorization: `Bearer ${token}` },
					})
				).json(),
			).toBeNull();
			expect(
				(
					await fetch(`${base}/api/rpc/snapshot`, {
						method: "POST",
						headers: {
							...json,
							origin: base,
							authorization: `Bearer ${token}`,
						},
						body: "{}",
					})
				).status,
			).toBe(401);

			const dev = await (
				await cli("/device", token, {
					method: "POST",
					body: JSON.stringify({ label: "build-box" }),
				})
			).json();
			expect(
				await (
					await cli("/device", token, {
						method: "POST",
						body: JSON.stringify({
							id: dev.id,
							label: "renamed",
							rename: true,
						}),
					})
				).json(),
			).toEqual({ id: dev.id, label: "renamed" });

			const agRes = await cli("/agents", token, {
				method: "POST",
				body: JSON.stringify({ deviceId: dev.id, label: "Claude Code" }),
			});
			expect(agRes.status).toBe(201);
			const agent = await agRes.json();
			expect(agent.token).toMatch(/^ts_/);
			const initMcp = () =>
				fetch(`${base}/mcp`, {
					method: "POST",
					headers: {
						...json,
						accept: "application/json, text/event-stream",
						authorization: `Bearer ${agent.token}`,
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-06-18",
							capabilities: {},
							clientInfo: { name: "cli", version: "1" },
						},
					}),
				});
			expect((await initMcp()).status).toBe(200);
			expect(
				(await cli(`/agents/${agent.id}`, token, { method: "DELETE" })).status,
			).toBe(204);
			expect((await initMcp()).status).toBe(401);

			expect((await cli("/sign-out", token, { method: "POST" })).status).toBe(
				204,
			);
			expect((await cli("/account", token)).status).toBe(401);
		});

		it("isolates accounts, reuses case-insensitive device names and guards code approval/denial/lookup", async () => {
			const owner = await person(),
				other = await person();
			const mine = await signIn(owner, "Build-Box"),
				theirs = await signIn(other);
			const same = await (
				await cli("/account", await signIn(owner, "build-box"))
			).json();
			const orig = await (await cli("/account", mine)).json();
			expect(same.device).toEqual(orig.device);

			const dev = await (
				await cli("/device", mine, {
					method: "POST",
					body: JSON.stringify({ label: "owner-box" }),
				})
			).json();
			const ag = await (
				await cli("/agents", mine, {
					method: "POST",
					body: JSON.stringify({ deviceId: dev.id, label: "Codex" }),
				})
			).json();
			expect(
				await (await cli(`/agents?deviceId=${dev.id}`, theirs)).json(),
			).toEqual({ agents: [] });
			expect(
				(
					await cli("/agents", theirs, {
						method: "POST",
						body: JSON.stringify({ deviceId: dev.id, label: "X" }),
					})
				).status,
			).toBe(403);
			expect(
				(await cli(`/agents/${ag.id}`, theirs, { method: "DELETE" })).status,
			).toBe(404);

			// Invalid client, unbound, foreign, CSRF, expired, denied, raced, account mismatch, reset
			expect(
				(
					await auth("/device/code", {
						method: "POST",
						body: JSON.stringify({ client_id: "bad" }),
					})
				).status,
			).toBe(400);
			const unbound = await deviceCode();
			expect((await approve(unbound, owner)).status).toBe(400);
			await lookUp(unbound, other);
			expect((await approve(unbound, owner)).status).toBe(400);
			expect(
				(await approve(unbound, other, "x", "https://evil.example")).status,
			).toBe(403);
			expect(
				(
					await page(
						"/approve",
						{
							userCode: unbound.user_code,
							deviceName: "x",
							accountId: other.id,
						},
						owner,
					)
				).status,
			).toBe(409);

			const denied = await deviceCode();
			await lookUp(denied, owner);
			expect((await deny(denied, other)).status).toBe(400);
			expect((await deny(denied, owner)).status).toBe(204);
			expect((await poll(denied)).error).toBe("access_denied");

			const raced = await deviceCode();
			await lookUp(raced, owner);
			const outcomes = await Promise.all(
				["r-a", "r-b"].map((n) =>
					approve(raced, owner, n).then((r) => r.status),
				),
			);
			expect(outcomes.sort()).toEqual([200, 400]);

			// Lookup rate limit (10/account)
			const limited = await deviceCode();
			expect(
				(await page("/lookup", { userCode: limited.user_code })).status,
			).toBe(401);
			expect((await lookUp(limited, owner)).status).toBe(200);
			const statuses: number[] = [];
			for (let i = 0; i < 10; i++)
				statuses.push(
					(await page("/lookup", { userCode: "ZZZZ-ZZZZ" }, owner)).status,
				);
			expect(statuses).toContain(400);
			expect(statuses.at(-1)).toBe(429);
			expect((await lookUp(limited, owner)).status).toBe(429);

			// Emergency reset denies unredeemed approved code
			const reset = await deviceCode();
			await lookUp(reset, other);
			expect((await approve(reset, other)).status).toBe(200);
			await runtime.accounts.emergencyReset(
				other.id,
				"op",
				"Verified identity in person",
			);
			expect((await poll(reset)).access_token).toBeUndefined();
		});
	},
);
