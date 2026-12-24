import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAccountEmail } from "../apps/web/src/server/account-email";
import { createAccountService } from "../apps/web/src/server/accounts";
import type { Actor } from "../packages/api/src/contract";
import { digest, issueToken, secretBox } from "../packages/auth/src/index";
import { accountTestEnv, createAccountTestDatabase } from "./account-database";
import {
	clientAddressHeader,
	extractCookie,
	startFixture,
	TEST_PASSWORD,
} from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)("durable account security", () => {
	let runtime: typeof import("../apps/web/src/server/runtime");
	let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let base: string;
	let fixture: Awaited<ReturnType<typeof startFixture>>;
	const users: string[] = [];
	const clients: string[] = [];
	const password = TEST_PASSWORD;

	beforeAll(async () => {
		database = await createAccountTestDatabase();
		vi.stubEnv("DATABASE_URL", database.url);
		runtime = await import("../apps/web/src/server/runtime");
		base = accountTestEnv("BETTER_AUTH_URL");
		fixture = await startFixture();
	});
	afterAll(async () => {
		for (const id of users) {
			await runtime.pool.query(
				'update profiles set "purgeAfter"=now(),"deletedAt"=now() where "userId"=$1',
				[id],
			);
			await runtime.pool.query(
				'insert into profiles("userId","purgeAfter","deletedAt") select id,now(),now() from "user" where id=$1 on conflict("userId") do nothing',
				[id],
			);
		}
		await runtime.accounts.purgeExpired();
		for (const cid of clients)
			await runtime.pool.query(
				'delete from "oauthClient" where "clientId"=$1',
				[cid],
			);
		await fixture.close();
		await runtime.pool.end();
		await database.close();
		vi.unstubAllEnvs();
	});

	const req = (path: string, body: unknown, cookie = "", origin = base) =>
		new Request(`${base}/api/auth/${path}`, {
			method: "POST",
			headers: {
				Origin: origin,
				"Content-Type": "application/json",
				cookie,
				...clientAddressHeader(),
			},
			body: JSON.stringify(body),
		});

	async function signup(email: string | null = `${randomUUID()}@test.invalid`) {
		const token = issueToken();
		await runtime.pool.query(
			"insert into invitations(id,email,\"expiresAt\") values($1,$2,now() + interval '1 hour')",
			[digest(token), email ?? null],
		);
		const res = await runtime.handleAuth(
			req("sign-up/email", {
				name: "Account fixture",
				email: email ?? undefined,
				password,
				invitationToken: token,
			}),
		);
		expect(res.status).toBe(200);
		const data = await res.json();
		users.push(data.user.id);
		const cookie = extractCookie(res);
		const actor = await runtime.actorFromRequest(
			new Request(base, { headers: { cookie } }),
		);
		return {
			id: data.user.id,
			identifier: data.user.email as string,
			token,
			cookie,
			actor,
		};
	}

	async function seedAgent(actor: Actor) {
		const device = await runtime.services.addDevice(actor, "Account device");
		const agent = await runtime.services.addAgent(actor, {
			deviceId: device.id,
			label: "Account agent",
			expiresInDays: null,
		});
		return { device, agent };
	}

	it("consumes invitations once, supports cookie links and email-free IDs, and rejects invalid/concurrent claims", async () => {
		const user = await signup(null);
		expect(user.identifier).toMatch(/@users\.invalid$/);
		expect(
			(
				await runtime.handleAuth(
					req("sign-up/email", {
						name: "Replay",
						password,
						invitationToken: user.token,
					}),
				)
			).status,
		).toBe(403);

		const linkTok = issueToken();
		await runtime.pool.query(
			"insert into invitations(id,email,\"expiresAt\") values($1,null,now() + interval '1 hour')",
			[digest(linkTok)],
		);
		const acc = await runtime.handleAuth(
			new Request(`${base}/api/auth/accept-invitation/${linkTok}`),
		);
		expect(acc.status).toBe(303);
		expect(acc.headers.get("location")).toBe("/auth/sign-up");
		expect(acc.headers.get("set-cookie")).toContain("HttpOnly");
		const cookie = extractCookie(acc);
		expect(
			(
				await (
					await runtime.handleAuth(
						new Request(`${base}/api/auth/account-options`, {
							headers: { cookie },
						}),
					)
				).json()
			).invitation,
		).toEqual({ email: null });
		const reg = await runtime.handleAuth(
			req("sign-up/email", { name: "Cookie inv", password, email: "" }, cookie),
		);
		expect(reg.status).toBe(200);
		users.push((await reg.json()).user.id);
		expect(
			(
				await runtime.handleAuth(
					new Request(`${base}/api/auth/accept-invitation/${linkTok}`),
				)
			).status,
		).toBe(400);

		const tok = issueToken(),
			email = `${randomUUID()}@test.invalid`;
		await runtime.pool.query(
			"insert into invitations(id,email,\"expiresAt\") values($1,$2,now() + interval '1 hour')",
			[digest(tok), email],
		);
		expect(
			await runtime.accounts.consumeInvitation(email, tok, false, true),
		).toBe(false);
		expect(
			await runtime.accounts.consumeInvitation(
				"other@test.invalid",
				tok,
				true,
				true,
			),
		).toBe(false);
		const raced = await Promise.all(
			Array.from({ length: 6 }, () =>
				runtime.accounts.consumeInvitation(email, tok, true, true),
			),
		);
		expect(raced.filter(Boolean)).toHaveLength(1);
		const exp = issueToken();
		await runtime.pool.query(
			"insert into invitations(id,email,\"expiresAt\") values($1,null,now() - interval '1 second')",
			[digest(exp)],
		);
		expect(
			await runtime.accounts.consumeInvitation(email, exp, true, true),
		).toBe(false);
	});

	it("detects URL-only connections, blocks SSRF, and composes all-agent grants with per-agent blocks", async () => {
		const owner = await signup(),
			other = await signup();
		const conn = await runtime.services.addConnection(owner.actor, {
			url: fixture.url,
			transport: "auto",
			authentication: "auto",
			headers: {},
		});
		expect(conn).toMatchObject({
			transport: "http",
			authentication: "headers",
			status: "reachable",
		});
		expect(
			(
				await runtime.pool.query('select id from activity where "ownerId"=$1', [
					owner.actor.userId,
				])
			).rows,
		).toEqual([]);
		await expect(
			runtime.services.addConnection(owner.actor, {
				url: "http://169.254.169.254/mcp",
				transport: "auto",
				authentication: "auto",
				headers: {},
			}),
		).rejects.toThrow();

		const rules = {
			full: true,
			allow: { tools: [], resources: [], prompts: [] },
			block: { tools: [], resources: [], prompts: [] },
		};
		await runtime.services.saveAllAgentGrant(owner.actor, {
			from: { connectionId: conn.id, version: null },
			rules,
		});
		const { agent } = await seedAgent(owner.actor);
		expect(
			(
				await runtime.services.agentCatalog(owner.actor, {
					agentId: agent.id,
					connectionId: conn.id,
				})
			).tools.map((t) => t.name),
		).toEqual(["read_docs", "write_note", "delete_note"]);
		await runtime.services.saveGrant(owner.actor, {
			from: { agentId: agent.id, connectionId: conn.id, version: null },
			rules: {
				...rules,
				full: false,
				block: { tools: ["delete_note"], resources: [], prompts: [] },
			},
		});
		await expect(
			runtime.services.testTool(owner.actor, {
				agentId: agent.id,
				connectionId: conn.id,
				name: "delete_note",
				arguments: {},
			}),
		).rejects.toThrow("blocks it for this agent");
		await expect(
			runtime.services.saveAllAgentGrant(other.actor, {
				from: { connectionId: conn.id, version: null },
				rules,
			}),
		).rejects.toThrow();
		const [everyone] = (await runtime.services.snapshot(owner.actor))
			.allAgentGrants;
		await runtime.services.removeAllAgentGrant(owner.actor, {
			from: { connectionId: conn.id, version: everyone.version },
		});
		expect(
			(await runtime.services.snapshot(owner.actor)).allAgentGrants,
		).toEqual([]);
	});

	it("handles recovery codes, freshness, concurrency, OAuth/agent revocation and lock-race session revocation", async () => {
		const owner = await signup();
		const { agent } = await seedAgent(owner.actor);
		const first = await runtime.services.rotateRecoveryCodes(owner.actor);
		expect(first.codes).toHaveLength(10);
		expect(
			(
				await runtime.pool.query(
					'select hash from recovery_codes where "userId"=$1',
					[owner.id],
				)
			).rows.map((r) => r.hash),
		).toEqual(first.codes.map(digest));
		const next = await runtime.services.rotateRecoveryCodes(owner.actor);
		await expect(
			runtime.accounts.recover(owner.identifier, first.codes[0], password),
		).rejects.toThrow();

		const cid = randomUUID(),
			rid = randomUUID(),
			aid = randomUUID();
		clients.push(cid);
		await runtime.pool.query(
			'insert into "oauthClient"(id,"clientId","redirectUris","userId") values($1,$1,$2,$3)',
			[cid, [`${base}/callback`], owner.id],
		);
		await runtime.pool.query(
			'insert into "oauthRefreshToken"(id,token,"clientId","userId","referenceId","expiresAt","createdAt",scopes) values($1,$2,$3,$4,$5,now()+interval \'1 hour\',now(),$6)',
			[rid, randomUUID(), cid, owner.id, agent.id, ["mcp:access"]],
		);
		await runtime.pool.query(
			'insert into "oauthAccessToken"(id,token,"clientId","userId","refreshId","expiresAt","createdAt",scopes) values($1,$2,$3,$4,$5,now()+interval \'1 hour\',now(),$6)',
			[aid, randomUUID(), cid, owner.id, rid, ["mcp:access"]],
		);

		const res = await Promise.allSettled(
			Array.from({ length: 4 }, () =>
				runtime.accounts.recover(owner.identifier, next.codes[0], password),
			),
		);
		expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(
			(
				await runtime.pool.query('select 1 from session where "userId"=$1', [
					owner.id,
				])
			).rowCount,
		).toBe(0);
		expect(
			(
				await runtime.pool.query(
					'select "revokedAt" from authorizations where "agentId"=$1',
					[agent.id],
				)
			).rows[0].revokedAt,
		).toBeTruthy();
		expect(
			(
				await runtime.pool.query(
					'select revoked from "oauthAccessToken" where id=$1',
					[aid],
				)
			).rows[0].revoked,
		).toBeTruthy();
		expect(
			(
				await runtime.pool.query(
					'select revoked from "oauthRefreshToken" where id=$1',
					[rid],
				)
			).rows[0].revoked,
		).toBeTruthy();

		// Freshness & lock-race revocation
		const fresh = await signup();
		await runtime.pool.query(
			"update session set \"createdAt\"=now() - interval '11 minutes' where id=$1",
			[fresh.actor.sessionId],
		);
		await expect(
			runtime.services.rotateRecoveryCodes(fresh.actor),
		).rejects.toThrow("Sign in again");

		const racer = await signup();
		const dev = await runtime.services.addDevice(racer.actor, "Race dev");
		const tx = await runtime.pool.connect();
		try {
			await tx.query("BEGIN");
			await tx.query('select id from "user" where id=$1 FOR UPDATE', [
				racer.id,
			]);
			const p1 = runtime.services
				.addAgent(racer.actor, {
					deviceId: dev.id,
					label: "R",
					expiresInDays: null,
				})
				.then(
					() => "ok",
					() => "denied",
				);
			const p2 = runtime.services.rotateRecoveryCodes(racer.actor).then(
				() => "ok",
				() => "denied",
			);
			await tx.query('delete from session where "userId"=$1', [racer.id]);
			await tx.query("COMMIT");
			expect(await p1).toBe("denied");
			expect(await p2).toBe("denied");
		} finally {
			tx.release();
		}
	});

	it("verifies email links that are unbound or bound to the account, and refuses one bound to another account", async () => {
		// The HS256 token Better Auth's createEmailVerificationToken signs.
		const verificationToken = (payload: Record<string, string>) => {
			const now = Math.floor(Date.now() / 1000);
			const part = (value: unknown) =>
				Buffer.from(JSON.stringify(value)).toString("base64url");
			const signed = `${part({ alg: "HS256" })}.${part({ ...payload, iat: now, exp: now + 3600 })}`;
			const signature = createHmac(
				"sha256",
				accountTestEnv("BETTER_AUTH_SECRET"),
			)
				.update(signed)
				.digest("base64url");
			return `${signed}.${signature}`;
		};
		const verify = (token: string) =>
			runtime.handleAuth(
				new Request(`${base}/api/auth/verify-email?token=${token}`),
			);
		const verified = async (id: string) =>
			(
				await runtime.pool.query(
					'select "emailVerified" from "user" where id=$1',
					[id],
				)
			).rows[0].emailVerified;
		const setupAccount = await signup();
		const signUpAccount = await signup();

		const foreign = await verify(
			verificationToken({
				email: setupAccount.identifier,
				userId: signUpAccount.id,
			}),
		);
		expect(foreign.status).toBe(401);
		expect((await foreign.json()).code).toBe("INVALID_TOKEN");
		expect(await verified(setupAccount.id)).toBe(false);

		// The guided setup flow sends a link without a user binding.
		expect(
			(await verify(verificationToken({ email: setupAccount.identifier })))
				.status,
		).toBe(200);
		expect(await verified(setupAccount.id)).toBe(true);

		expect(
			(
				await verify(
					verificationToken({
						email: signUpAccount.identifier,
						userId: signUpAccount.id,
					}),
				)
			).status,
		).toBe(200);
		expect(await verified(signUpAccount.id)).toBe(true);
	});

	it("enforces deletion, restoration, operator suspension, emergency reset and purge deadlines", async () => {
		const owner = await signup();
		const { agent } = await seedAgent(owner.actor);
		const { codes } = await runtime.services.rotateRecoveryCodes(owner.actor);
		const del = await runtime.services.deleteAccount(owner.actor);
		expect(new Date(del.purgeAfter).getTime() - Date.now()).toBeGreaterThan(
			6.9 * 86400000,
		);
		expect(
			(
				await runtime.handleAuth(
					req("sign-in/email", { email: owner.identifier, password }),
				)
			).status,
		).toBe(403);
		await runtime.accounts.recover(owner.identifier, codes[0], password);
		expect(
			(await runtime.services.snapshot(owner.actor)).agents.some(
				(a) => a.id === agent.id,
			),
		).toBe(false);
		expect(
			(
				await runtime.handleAuth(
					req("sign-in/email", { email: owner.identifier, password }),
				)
			).status,
		).toBe(200);

		const ops = await signup();
		const opsCodes = (await runtime.services.rotateRecoveryCodes(ops.actor))
			.codes;
		await expect(runtime.accounts.deleteAccount(ops.id, "op")).rejects.toThrow(
			"Suspend",
		);
		await runtime.accounts.suspend(ops.id, "op", true);
		await expect(
			runtime.accounts.recover(ops.identifier, opsCodes[0], password),
		).rejects.toThrow();
		await runtime.accounts.deleteAccount(ops.id, "op");
		await runtime.accounts.suspend(ops.id, "op", false);
		await expect(runtime.services.snapshot(ops.actor)).rejects.toThrow();

		const em = await signup();
		await expect(
			runtime.accounts.emergencyReset(em.id, "op", "short"),
		).rejects.toThrow("meaningful reason");
		const emCode = await runtime.accounts.emergencyReset(
			em.id,
			"op",
			"Verified identity in person",
		);
		expect(
			(
				await runtime.pool.query('select 1 from account where "userId"=$1', [
					em.id,
				])
			).rowCount,
		).toBe(0);
		const audit = (
			await runtime.pool.query(
				"select * from account_audit where \"subjectId\"=$1 and action='emergency-reset'",
				[em.id],
			)
		).rows[0];
		expect(JSON.stringify(audit)).not.toContain(emCode);
		await runtime.accounts.recover(em.identifier, emCode, password);
		await expect(
			runtime.accounts.recover(em.identifier, emCode, password),
		).rejects.toThrow();

		await runtime.accounts.deleteAccount(em.id, em.id);
		await runtime.pool.query(
			'update profiles set "purgeAfter"=now() - interval \'1 second\' where "userId"=$1',
			[em.id],
		);
		await Promise.all([
			runtime.accounts.purgeExpired(),
			runtime.accounts.purgeExpired(),
		]);
		expect(
			(await runtime.pool.query('select 1 from "user" where id=$1', [em.id]))
				.rowCount,
		).toBe(0);
	});

	it(
		"queues encrypted verified-email recovery, retries durably, and enforces origins and body limits",
		{ timeout: 45_000 },
		async () => {
			const owner = await signup();
			const box = secretBox(accountTestEnv("ENCRYPTION_KEY"));
			const sent: { to: string; subject: string; text: string }[] = [];
			let fail = true;
			const mail = createAccountEmail(runtime.pool, box, async (m) => {
				if (fail) throw new Error("outage");
				sent.push(m);
			});
			const svc = createAccountService(runtime.pool, {
				enqueueRecovery: async (tx, uid, email, code) =>
					mail.enqueue(
						tx,
						uid,
						digest(code),
						{ to: email, subject: "Recovery", text: code },
						new Date(Date.now() + 900000),
					),
			});
			await svc.requestEmailRecovery(owner.identifier);
			expect(
				(
					await runtime.pool.query(
						'select 1 from account_email_outbox where "userId"=$1',
						[owner.id],
					)
				).rowCount,
			).toBe(0);
			await runtime.pool.query(
				'update "user" set "emailVerified"=true where id=$1',
				[owner.id],
			);
			await Promise.all([
				svc.requestEmailRecovery(owner.identifier),
				svc.requestEmailRecovery(owner.identifier),
			]);
			expect(
				(
					await runtime.pool.query(
						'select * from account_email_outbox where "userId"=$1',
						[owner.id],
					)
				).rows,
			).toHaveLength(1);
			await mail.flush();
			expect(sent).toHaveLength(0);
			await runtime.pool.query(
				'update account_email_outbox set "availableAt"=now() where "userId"=$1',
				[owner.id],
			);
			fail = false;
			await Promise.all([mail.flush(), mail.flush()]);
			expect(sent).toHaveLength(1);
			await svc.recover(owner.identifier, sent[0].text, password);

			expect(
				(
					await runtime.handleAuth(
						req("recover-account", { identifier: "u", code: "x", password }),
					)
				).status,
			).toBe(400);
			expect(
				(
					await runtime.handleAuth(
						req(
							"recover-account",
							{ identifier: "u", code: "x", password },
							"",
							"https://other.invalid",
						),
					)
				).status,
			).toBe(403);
			expect(
				await (
					await runtime.handleAuth(
						req("request-account-recovery", { identifier: "u" }),
					)
				).json(),
			).toEqual({ ok: true });
			for (const p of ["request-account-recovery", "recover-account"]) {
				expect(
					(
						await runtime.handleAuth(
							req(p, { identifier: "x".repeat(20 * 1024) }),
						)
					).status,
				).toBe(413);
				expect(
					(
						await runtime.handleAuth(
							new Request(`${base}/api/auth/${p}`, {
								method: "POST",
								headers: { Origin: base, "Content-Type": "application/json" },
								body: new ReadableStream<Uint8Array>(),
								duplex: "half",
							} as RequestInit),
						)
					).status,
				).toBe(408);
			}
		},
	);
});
