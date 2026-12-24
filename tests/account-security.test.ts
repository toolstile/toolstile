import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAccountService } from "../apps/web/src/server/accounts";
import { accountFence } from "../apps/web/src/server/fences";
import {
	createAccountSecurity,
	createAuth,
	issueToken,
	liveSession,
} from "../packages/auth/src/index";
import { authSchema } from "../packages/database/src/schema";
import { transaction } from "../packages/database/src/transaction";
import { createAccountTestDatabase } from "./account-database";
import {
	apiClient,
	clientAddressHeader,
	defined,
	extractCookie,
	signUpInvited,
	TEST_PASSWORD,
} from "./helpers";

const newPassword = "changed-password-12345";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"changing a password while signed in",
	() => {
		const base = process.env.TEST_BASE_URL ?? "";
		let runtime: typeof import("../apps/web/src/server/runtime");
		beforeAll(async () => {
			runtime = await import("../apps/web/src/server/runtime");
		});
		afterAll(async () => {
			await runtime?.pool.end();
		});

		const signIn = (email: string, password: string) =>
			fetch(`${base}/api/auth/sign-in/email`, {
				method: "POST",
				headers: {
					Origin: base,
					"Content-Type": "application/json",
					...clientAddressHeader(),
				},
				body: JSON.stringify({ email, password }),
			});
		async function call(cookie: string, name: string, input?: unknown) {
			const response = await fetch(`${base}/api/rpc/${name}`, {
				method: "POST",
				headers: { cookie, origin: base, "Content-Type": "application/json" },
				body: JSON.stringify({ json: input }),
			});
			const body = await response.json();
			return {
				status: response.status,
				message: (body.json?.message ?? body.message) as string | undefined,
			};
		}
		const signedIn = async (cookie: string) =>
			(await call(cookie, "accountStatus")).status === 200;

		/** This browser, another browser, a command-line sign-in and a working agent. */
		async function person() {
			const signed = await signUpInvited(runtime.pool, base);
			expect(signed.response.status).toBe(200);
			const email = defined(signed.email);
			const other = extractCookie(await signIn(email, TEST_PASSWORD));
			const commandLine = extractCookie(await signIn(email, TEST_PASSWORD));
			const api = apiClient(base, signed.cookie);
			const device = await api.addDevice({ label: "Laptop" });
			const agent = await api.addAgent({
				label: "Editor",
				deviceId: device.id,
				expiresInDays: null,
			});
			const {
				rows: [user],
			} = await runtime.pool.query<{ id: string }>(
				'select id from "user" where email=$1',
				[email],
			);
			await runtime.pool.query(
				`insert into cli_device_links("deviceCode","userId","deviceId","sessionId")
				select $1,$2,$3,id from session where token=$4`,
				[
					randomUUID(),
					user.id,
					device.id,
					decodeURIComponent(
						defined(commandLine.match(/session_token=([^;]+)/)?.[1]),
					).split(".")[0],
				],
			);
			const agentWorks = async () => {
				const response = await fetch(`${base}/mcp`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${agent.token}`,
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-03-26",
							capabilities: {},
							clientInfo: { name: "agent", version: "1" },
						},
					}),
				});
				await response.body?.cancel();
				return response.status === 200;
			};
			expect(await agentWorks()).toBe(true);
			return {
				id: user.id,
				email,
				cookie: signed.cookie,
				other,
				commandLine,
				agentWorks,
			};
		}
		const audits = async (id: string) =>
			(
				await runtime.pool.query<{ action: string }>(
					'select action from account_audit where "subjectId"=$1 order by "createdAt"',
					[id],
				)
			).rows.map((row) => row.action);

		it("refuses a wrong current password, then ends other browsers and keeps agents working", async () => {
			const owner = await person();
			const wrong = await call(owner.cookie, "changePassword", {
				currentPassword: "not-the-password",
				newPassword,
			});
			expect(wrong).toEqual({
				status: 400,
				message: "The current password is incorrect.",
			});
			expect(await signedIn(owner.other)).toBe(true);
			expect(await audits(owner.id)).toEqual([]);

			// Sign-ins that were started but not finished by a session about to end.
			await runtime.pool.query(
				`insert into device_code(id,"deviceCode","userCode","userId","expiresAt",status) values($1,$1,$1,$2,now()+interval '5 minutes','approved')`,
				[randomUUID(), owner.id],
			);
			await runtime.pool.query(
				`insert into recovery_codes(hash,"userId",purpose) values($1,$3,'email'),($2,$3,'recovery')`,
				[randomUUID(), randomUUID(), owner.id],
			);
			expect(
				(
					await call(owner.cookie, "changePassword", {
						currentPassword: TEST_PASSWORD,
						newPassword,
					})
				).status,
			).toBe(200);

			expect(await signedIn(owner.cookie)).toBe(true);
			expect(await signedIn(owner.other)).toBe(false);
			expect(await signedIn(owner.commandLine)).toBe(true);
			expect(await owner.agentWorks()).toBe(true);
			expect((await signIn(owner.email, TEST_PASSWORD)).status).toBe(401);
			expect((await signIn(owner.email, newPassword)).status).toBe(200);
			expect(await audits(owner.id)).toEqual(["password-changed"]);
			expect(
				(
					await runtime.pool.query(
						'select status from device_code where "userId"=$1',
						[owner.id],
					)
				).rows,
			).toEqual([{ status: "denied" }]);
			expect(
				(
					await runtime.pool.query(
						'select purpose from recovery_codes where "userId"=$1',
						[owner.id],
					)
				).rows,
			).toEqual([{ purpose: "recovery" }]);
		});

		it("disconnects agents and command-line sign-ins only when asked", async () => {
			const owner = await person();
			expect(
				(
					await call(owner.cookie, "changePassword", {
						currentPassword: TEST_PASSWORD,
						newPassword,
						disconnectAgents: true,
					})
				).status,
			).toBe(200);
			expect(await signedIn(owner.cookie)).toBe(true);
			expect(await signedIn(owner.other)).toBe(false);
			expect(await signedIn(owner.commandLine)).toBe(false);
			expect(await owner.agentWorks()).toBe(false);
		});

		it("signs out other browsers without touching the password or agents", async () => {
			const owner = await person();
			const stranger = await person();
			expect((await call(owner.cookie, "signOutOtherSessions")).status).toBe(
				200,
			);
			expect(await signedIn(owner.cookie)).toBe(true);
			expect(await signedIn(owner.other)).toBe(false);
			expect((await call(owner.other, "signOutOtherSessions")).status).toBe(
				401,
			);
			expect(await signedIn(owner.commandLine)).toBe(true);
			expect(await owner.agentWorks()).toBe(true);
			expect(await signedIn(stranger.other)).toBe(true);
			expect((await signIn(owner.email, TEST_PASSWORD)).status).toBe(200);
		});

		it("refuses an account without a password and repeated guesses", async () => {
			const owner = await person();
			const guess = () =>
				call(owner.cookie, "changePassword", {
					currentPassword: "not-the-password",
					newPassword,
				});
			const statuses = [];
			for (let n = 0; n < 11; n++) statuses.push((await guess()).status);
			expect(statuses).toEqual([...Array(10).fill(400), 429]);

			await runtime.pool.query(
				`update account set "providerId"='github',password=null where "userId"=$1`,
				[owner.id],
			);
			expect(await guess()).toEqual({
				status: 400,
				message: "This account signs in without a password.",
			});
		});
	},
);

describe("a password change that overlaps another account change", () => {
	let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let auth: ReturnType<typeof createAuth>;
	let accounts: ReturnType<typeof createAccountService>;
	beforeAll(async () => {
		database = await createAccountTestDatabase();
		accounts = createAccountService(database.pool);
		auth = createAuth({
			database: database.db,
			schema: authSchema,
			baseURL: "http://localhost:4310",
			secret: "account-security-test-secret-".repeat(2),
			canRegister: async () => true,
		});
	}, 30_000);
	afterAll(async () => {
		await database?.close();
	});
	type Actor = { userId: string; sessionId: string };
	/** `between` runs after the current password was read and before the change commits. */
	const security = (between: (actor: string) => Promise<unknown>) =>
		createAccountSecurity<Actor>({
			pool: database.pool,
			transaction: (actor, work) =>
				transaction(
					database.pool,
					async (tx) => {
						if (!(await liveSession(tx, actor))) throw new Error("signed out");
						return work(tx);
					},
					{ fences: [accountFence(actor.userId)] },
				),
			changed: (tx, actor, change) =>
				accounts.securityChanged(tx, actor.userId, change),
			attempt: async (userId) => {
				await between(userId);
				return true;
			},
		});
	async function person() {
		const email = `${issueToken().toLowerCase()}@test.invalid`;
		const { user } = await auth.api.signUpEmail({
			body: { email, password: TEST_PASSWORD, name: "Overlap" },
		});
		const {
			rows: [session],
		} = await database.pool.query<{ id: string }>(
			'select id from session where "userId"=$1',
			[user.id],
		);
		return { email, actor: { userId: user.id, sessionId: session.id } };
	}
	const passwordOf = async (userId: string) =>
		(
			await database.pool.query<{ password: string }>(
				'select password from account where "userId"=$1',
				[userId],
			)
		).rows[0]?.password;
	const input = { currentPassword: TEST_PASSWORD, newPassword };

	it("never overrides a recovery, a deletion or another password change", async () => {
		const recovered = await person();
		const [code] = await accounts.rotateCodes(recovered.actor.userId);
		await expect(
			security(() =>
				accounts.recover(recovered.email, code, "recovered-password-1"),
			).changePassword(recovered.actor, input),
		).rejects.toThrow("signed out");
		await auth.api.signInEmail({
			body: { email: recovered.email, password: "recovered-password-1" },
		});

		const deleted = await person();
		const before = await passwordOf(deleted.actor.userId);
		await expect(
			security((userId) =>
				accounts.deleteAccount(userId, userId, deleted.actor.sessionId),
			).changePassword(deleted.actor, input),
		).rejects.toThrow("signed out");
		expect(await passwordOf(deleted.actor.userId)).toBe(before);

		const changed = await person();
		const first = vi.fn(async () => {});
		await expect(
			security(() =>
				security(first).changePassword(changed.actor, {
					...input,
					newPassword: "first-password-12345",
				}),
			).changePassword(changed.actor, input),
		).rejects.toThrow("changed somewhere else");
		expect(first).toHaveBeenCalledOnce();
		await auth.api.signInEmail({
			body: { email: changed.email, password: "first-password-12345" },
		});
	});
});
