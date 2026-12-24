import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vitest";
import { createAccountService } from "../apps/web/src/server/accounts";
import { createAuth, digest, issueToken } from "../packages/auth/src/index";
import { authSchema } from "../packages/database/src/index";
import { accountTestEnv, createAccountTestDatabase } from "./account-database";
import { clientAddressHeader, extractCookie } from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"invitation-aware social callbacks",
	() => {
		let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
		let accounts: ReturnType<typeof createAccountService>;
		let auth: ReturnType<typeof createAuth>;
		let base: string,
			email = "",
			subject = "",
			verified = true,
			nonce: string | null = null;
		const { privateKey, publicKey } = generateKeyPairSync("rsa", {
			modulusLength: 2048,
		});
		const fixtureUsers: string[] = [];
		let error: MockInstance<typeof console.error>;

		beforeAll(async () => {
			base = accountTestEnv("BETTER_AUTH_URL");
			storage = await createAccountTestDatabase();
			accounts = createAccountService(storage.pool);
			auth = createAuth({
				database: storage.db,
				schema: authSchema,
				baseURL: base,
				secret: accountTestEnv("BETTER_AUTH_SECRET"),
				cookiePrefix: "social-fixture",
				socialProviders: {
					github: {
						clientId: "github-fixture",
						clientSecret: "github-fixture-secret",
					},
					google: {
						clientId: "google-fixture",
						clientSecret: "google-fixture-secret",
					},
				},
				canRegister: (e, id) =>
					accounts.consumeInvitation(
						e,
						id?.invitationToken ?? "",
						!!id?.verified,
						true,
					),
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = String(input instanceof Request ? input.url : input);
				if (url === "https://github.com/login/oauth/access_token")
					return Response.json({
						access_token: "fixture-social-access",
						token_type: "bearer",
						scope: "read:user,user:email",
					});
				if (url === "https://api.github.com/user")
					return Response.json({
						id: subject,
						name: "Fixture",
						login: "fixture",
						email,
						avatar_url: null,
					});
				if (url === "https://api.github.com/user/emails")
					return Response.json([{ email, primary: true, verified }]);
				if (url === "https://oauth2.googleapis.com/token") {
					const h = Buffer.from(
						JSON.stringify({ alg: "RS256", kid: "fixture-key", typ: "JWT" }),
					).toString("base64url");
					const c = Buffer.from(
						JSON.stringify({
							iss: "https://accounts.google.com",
							aud: "google-fixture",
							sub: subject,
							email,
							email_verified: verified,
							name: "Fixture",
							iat: Math.floor(Date.now() / 1000),
							exp: Math.floor(Date.now() / 1000) + 3600,
							...(nonce ? { nonce } : {}),
						}),
					).toString("base64url");
					const sig = createSign("RSA-SHA256")
						.update(`${h}.${c}`)
						.sign(privateKey)
						.toString("base64url");
					return Response.json({
						access_token: "fixture-google-access",
						token_type: "bearer",
						id_token: `${h}.${c}.${sig}`,
						expires_in: 3600,
					});
				}
				if (url === "https://www.googleapis.com/oauth2/v3/certs")
					return Response.json({
						keys: [
							{
								...publicKey.export({ format: "jwk" }),
								kid: "fixture-key",
								alg: "RS256",
								use: "sig",
							},
						],
					});
				throw new Error(`Unexpected social fixture fetch: ${url}`);
			});
		});
		afterAll(async () => {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			for (const uid of fixtureUsers)
				await storage.pool.query(
					'insert into profiles("userId","deletedAt","purgeAfter") values($1,now(),now()) on conflict("userId") do update set "deletedAt"=now(),"purgeAfter"=now()',
					[uid],
				);
			await accounts.purgeExpired();
			await storage.close();
		});
		beforeEach(() => {
			error = vi.spyOn(console, "error").mockImplementation(() => {});
		});
		afterEach(() => {
			try {
				for (const c of error.mock.calls)
					expect(c).toEqual([
						"Authentication operation failed",
						expect.stringMatching(/^(error|warn)$/),
					]);
			} finally {
				error.mockRestore();
			}
		});

		async function invite(invitedEmail: string | null) {
			const token = issueToken();
			await storage.pool.query(
				"insert into invitations(id,email,\"expiresAt\") values($1,$2,now()+interval '1 hour')",
				[digest(token), invitedEmail],
			);
			return token;
		}
		async function social(provider: "github" | "google", token?: string) {
			const res = await auth.handler(
				new Request(`${base}/api/auth/sign-in/social`, {
					method: "POST",
					headers: {
						Origin: base,
						"Content-Type": "application/json",
						...clientAddressHeader(),
					},
					body: JSON.stringify({
						provider,
						callbackURL: `${base}/`,
						additionalData: token ? { invitationToken: token } : undefined,
					}),
				}),
			);
			expect(res.status).toBe(200);
			const authUrl = new URL((await res.json()).url);
			nonce = authUrl.searchParams.get("nonce");
			return auth.handler(
				new Request(
					`${base}/api/auth/callback/${provider}?state=${authUrl.searchParams.get("state")}&code=fixture-code`,
					{ headers: { cookie: extractCookie(res) } },
				),
			);
		}

		it.each(["github", "google"] as const)(
			"%s enforces invitations, verified email, encrypted tokens and repeat sign-in",
			async (provider) => {
				email = `${randomUUID()}@test.invalid`;
				subject = randomUUID();
				verified = true;
				expect((await social(provider)).headers.get("location")).toContain(
					"error",
				);
				const badTok = await invite(`${randomUUID()}@test.invalid`);
				expect(
					(await social(provider, badTok)).headers.get("location"),
				).toContain("error");

				const tok = await invite(email);
				expect((await social(provider, tok)).headers.get("location")).toBe(
					`${base}/`,
				);
				const {
					rows: [person],
				} = await storage.pool.query('select id from "user" where email=$1', [
					email,
				]);
				fixtureUsers.push(person.id);
				expect(
					(
						await storage.pool.query("select 1 from invitations where id=$1", [
							digest(tok),
						])
					).rowCount,
				).toBe(0);
				const stored = (
					await storage.pool.query<{
						accessToken: string;
						idToken: string | null;
					}>('select "accessToken","idToken" from account where "userId"=$1', [
						person.id,
					])
				).rows[0];
				expect(stored?.accessToken).not.toContain(
					provider === "github"
						? "fixture-social-access"
						: "fixture-google-access",
				);
				expect(stored?.idToken).toBeNull();
				expect((await social(provider)).headers.get("location")).toBe(
					`${base}/`,
				);

				// Unverified email refused without consuming email-free invite; verified succeeds
				email = `${randomUUID()}@test.invalid`;
				subject = randomUUID();
				verified = false;
				const free = await invite(null);
				expect(
					(await social(provider, free)).headers.get("location"),
				).toContain("error");
				expect(
					(
						await storage.pool.query("select 1 from invitations where id=$1", [
							digest(free),
						])
					).rowCount,
				).toBe(1);
				verified = true;
				expect((await social(provider, free)).headers.get("location")).toBe(
					`${base}/`,
				);
				fixtureUsers.push(
					(
						await storage.pool.query('select id from "user" where email=$1', [
							email,
						])
					).rows[0].id,
				);
			},
		);

		it("does not implicitly link a different provider on matching verified email", async () => {
			email = (
				await storage.pool.query('select email from "user" where id=$1', [
					fixtureUsers[0],
				])
			).rows[0].email;
			subject = randomUUID();
			verified = true;
			expect((await social("google")).headers.get("location")).toContain(
				"error",
			);
			expect(
				(
					await storage.pool.query(
						'select 1 from account where "userId"=$1 and "providerId"=\'google\'',
						[fixtureUsers[0]],
					)
				).rowCount,
			).toBe(0);
		});
	},
);
