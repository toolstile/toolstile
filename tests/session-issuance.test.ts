import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAccountService } from "../apps/web/src/server/accounts";
import { accountSessionIssuance } from "../apps/web/src/server/fences";
import { createAuth } from "../packages/auth/src/index";
import { authSchema } from "../packages/database/src/schema";
import { createAccountTestDatabase } from "./account-database";

describe("session issuance during account recovery", () => {
	let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let paused: { reached: () => void; release: Promise<void> } | undefined;
	let auth: ReturnType<typeof createAuth>;
	let accounts: ReturnType<typeof createAccountService>;

	beforeAll(async () => {
		database = await createAccountTestDatabase();
		accounts = createAccountService(database.pool);
		auth = createAuth({
			database: database.db,
			schema: authSchema,
			baseURL: "http://localhost:4310",
			secret: "session-issuance-test-secret-".repeat(2),
			canRegister: async () => true,
			canSignIn: async () => {
				const gate = paused;
				if (!gate) return;
				paused = undefined;
				gate.reached();
				await gate.release;
			},
			sessionIssuance: accountSessionIssuance(database.pool),
		});
	}, 30000);
	afterAll(async () => {
		await database?.close();
	});
	const sessions = async (uid: string) =>
		(
			await database.pool.query('select id from session where "userId"=$1', [
				uid,
			])
		).rowCount;

	it("checks microsecond precision, disables unsafe library routes, and refuses sessions after in-flight recovery", async () => {
		const sub = randomUUID();
		await database.pool.query(
			`insert into account_audit(id,"subjectId",actor,action,"createdAt") values($1,$2,$2,'account-recovered','2026-01-01 00:00:00.000100+00')`,
			[randomUUID(), sub],
		);
		const { revokedSince } = accountSessionIssuance(database.pool);
		expect(
			await revokedSince(database.pool, sub, "2026-01-01 00:00:00.000500+00"),
		).toBe(false);
		expect(
			await revokedSince(database.pool, sub, "2026-01-01 00:00:00.000050+00"),
		).toBe(true);

		for (const [method, path] of [
			["POST", "/change-password"],
			["GET", "/list-sessions"],
			["POST", "/revoke-session"],
			["POST", "/update-user"],
			["POST", "/change-email"],
			["POST", "/delete-user"],
			["POST", "/link-social"],
			["POST", "/unlink-account"],
			["POST", "/request-password-reset"],
			["POST", "/reset-password"],
		]) {
			const res = await auth.handler(
				new Request(`http://localhost:4310/api/auth${path}`, {
					method,
					headers: {
						origin: "http://localhost:4310",
						"content-type": "application/json",
					},
					...(method === "POST" ? { body: "{}" } : {}),
				}),
			);
			expect([path, res.status]).toEqual([path, 404]);
		}
		await expect(
			auth.api.changePassword({
				body: { currentPassword: "x".repeat(12), newPassword: "y".repeat(12) },
				headers: new Headers(),
			}),
		).rejects.toMatchObject({ statusCode: 404 });

		const email = `${randomUUID()}@test.invalid`,
			password = "original-password-1";
		const { user } = await auth.api.signUpEmail({
			body: { email, password, name: "Recovery race" },
		});
		const codes = await accounts.rotateCodes(user.id);
		await auth.api.signInEmail({ body: { email, password } });
		let reached!: () => void, release!: () => void;
		const atHook = new Promise<void>((r) => {
			reached = r;
		});
		paused = {
			reached,
			release: new Promise<void>((r) => {
				release = r;
			}),
		};
		const signIn = Promise.allSettled([
			auth.api.signInEmail({ body: { email, password } }),
		]);
		await atHook;
		await accounts.recover(email, codes[0], "recovered-password-1");
		expect(await sessions(user.id)).toBe(0);
		release();
		expect((await signIn)[0].status).toBe("rejected");
		expect(await sessions(user.id)).toBe(0);
		await auth.api.signInEmail({
			body: { email, password: "recovered-password-1" },
		});
		expect(await sessions(user.id)).toBe(1);
	});
});
