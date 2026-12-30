import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetPassword } from "../apps/web/scripts/admin-operations";
import { withTerminal } from "../apps/web/scripts/prompt";
import { createAuth } from "../packages/auth/src/index";
import { authSchema } from "../packages/database/src/schema";
import { createAccountTestDatabase } from "./account-database";

/** A terminal that types the next answer each time a question ends. */
function terminal(answers: string[]) {
	const input = Object.assign(new PassThrough(), {
		isTTY: true,
		raw: [] as boolean[],
		setRawMode(raw: boolean) {
			input.raw.push(raw);
		},
	});
	let shown = "";
	const output = {
		write(text: string | Uint8Array) {
			// A terminal echoes what is typed unless raw mode is on.
			if (String(text).includes("New password"))
				expect(input.raw.at(-1)).toBe(true);
			shown += String(text);
			if (/(: |\] )$/.test(String(text))) {
				const answer = answers.shift();
				if (answer !== undefined) setImmediate(() => input.write(answer));
			}
			return true;
		},
	};
	return { input, output, shown: () => shown };
}
/** Like `terminal`, but everything is typed before the first question. */
function typedAhead(text: string) {
	const screen = terminal([]);
	screen.input.write(text);
	return screen;
}

describe("reset-password command", () => {
	let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let auth: ReturnType<typeof createAuth>;
	const oldPassword = "forgotten-password-1";
	const newPassword = "remembered-password-1";

	beforeAll(async () => {
		database = await createAccountTestDatabase();
		auth = createAuth({
			database: database.db,
			schema: authSchema,
			baseURL: "http://localhost:4310",
			secret: "reset-password-test-secret-".repeat(2),
			canRegister: async () => true,
		});
	}, 30_000);
	afterAll(async () => {
		await database?.close();
	});

	const count = async (sql: string, ...values: unknown[]) =>
		(await database.pool.query(sql, values)).rows.length;
	/** An account with a browser session, a command-line sign-in, an agent and other ways in. */
	async function account() {
		const email = `${randomUUID()}@test.invalid`;
		const { user } = await auth.api.signUpEmail({
			body: { email, password: oldPassword, name: "Locked out" },
		});
		const cli = randomUUID(),
			device = randomUUID(),
			agent = randomUUID();
		const q = database.pool.query;
		await q(
			`insert into session(id,token,"expiresAt","userId") values($1,$1,now()+interval '1 hour',$2)`,
			[cli, user.id],
		);
		await q('insert into devices(id,label,"ownerId") values($1,$2,$3)', [
			device,
			"Laptop",
			user.id,
		]);
		await q(
			'insert into cli_device_links("deviceCode","userId","deviceId","sessionId") values($1,$2,$3,$4)',
			[randomUUID(), user.id, device, cli],
		);
		await q(
			'insert into agents(id,"ownerId","deviceId",label) values($1,$2,$3,$4)',
			[agent, user.id, device, "Editor"],
		);
		await q(
			'insert into authorizations(id,"agentId","tokenHash") values($1,$2,$1)',
			[randomUUID(), agent],
		);
		await q(
			`insert into account(id,"accountId","providerId","userId") values($1,$1,'github',$2)`,
			[randomUUID(), user.id],
		);
		await q('insert into recovery_codes(hash,"userId") values($1,$2)', [
			randomUUID(),
			user.id,
		]);
		return {
			id: user.id,
			email,
			cli,
			sessions: async () =>
				(
					await q<{ id: string }>('select id from session where "userId"=$1', [
						user.id,
					])
				).rows.map((row) => row.id),
			agentLive: async () =>
				(await count(
					'select 1 from authorizations where "agentId"=$1 and "revokedAt" is null',
					agent,
				)) === 1,
		};
	}
	const signIn = (email: string, password: string) =>
		auth.api.signInEmail({ body: { email, password } }).then(
			() => true,
			() => false,
		);

	it("sets the typed password, ends browser sessions, keeps agents and records the reset", async () => {
		const person = await account();
		const screen = terminal([
			// Backspace corrects a hidden answer, and an arrow key adds nothing to it.
			`${newPassword}x\u007f\u001b[A\r`,
			`${newPassword}\r`,
			"\r",
		]);
		await resetPassword(database.pool, person.email.toUpperCase(), screen);
		expect(screen.shown()).toContain("Password changed.");
		expect(screen.shown()).not.toContain(newPassword.slice(0, 5));
		expect(screen.input.raw).toEqual([true, false]);
		expect(await person.sessions()).toEqual([person.cli]);
		expect(await person.agentLive()).toBe(true);
		expect(
			await count('select 1 from recovery_codes where "userId"=$1', person.id),
		).toBe(0);
		expect(
			(
				await database.pool.query(
					'select "providerId" from account where "userId"=$1',
					[person.id],
				)
			).rows,
		).toEqual([{ providerId: "credential" }]);
		const { rows: audit } = await database.pool.query(
			'select * from account_audit where "subjectId"=$1',
			[person.id],
		);
		expect(audit).toMatchObject([
			{ action: "emergency-reset", actor: "server-command" },
		]);
		expect(JSON.stringify(audit)).not.toContain(newPassword);
		expect(await signIn(person.email, oldPassword)).toBe(false);
		expect(await signIn(person.email, newPassword)).toBe(true);
	});

	it("disconnects agents and command-line sign-ins when asked", async () => {
		const person = await account();
		const screen = typedAhead(`${newPassword}\r${newPassword}\ryes\r`);
		await resetPassword(database.pool, person.email, screen);
		expect(screen.shown()).not.toContain(newPassword);
		expect(await person.sessions()).toEqual([]);
		expect(await person.agentLive()).toBe(false);
	});

	it("reads \\r\\n as one line end, also when it arrives in two parts", async () => {
		const ask = (screen: ReturnType<typeof terminal>) =>
			withTerminal(screen, async (ask) => [
				await ask("One: "),
				await ask("Two: "),
				await ask("Three: "),
			]);
		expect(await ask(typedAhead("a\r\nb\r\nc\r\n"))).toEqual(["a", "b", "c"]);
		// Each `\n` arrives only once the next question is waiting; the last never does.
		expect(await ask(terminal(["a\r", "\nb\r", "\nc\r"]))).toEqual([
			"a",
			"b",
			"c",
		]);
		// Only the `\n` of a `\r\n` is skipped: an empty line still answers a question.
		expect(await ask(typedAhead("a\r\n\r\nc\r\n"))).toEqual(["a", "", "c"]);
		expect(await ask(typedAhead("a\n\nc\n"))).toEqual(["a", "", "c"]);
	});

	it("explains what is wrong and changes nothing", async () => {
		const person = await account();
		const before = await person.sessions();
		const attempt = (email: string | undefined, answers: string[] = []) =>
			resetPassword(database.pool, email, terminal(answers));
		await expect(attempt("nobody@example.com")).rejects.toThrow(
			"No account uses nobody@example.com",
		);
		await expect(attempt(undefined)).rejects.toThrow("requires an email");
		await expect(attempt(person.email, ["short\r"])).rejects.toThrow(
			"12 to 128 characters",
		);
		await expect(
			attempt(person.email, [`${newPassword}\r`, "something-else-1\r"]),
		).rejects.toThrow("do not match");
		await expect(attempt(person.email, ["\u0003"])).rejects.toThrow(
			"Cancelled",
		);
		await expect(
			resetPassword(database.pool, person.email, {
				input: new PassThrough(),
				output: { write: () => true },
			}),
		).rejects.toThrow("in a terminal");
		await database.pool.query(
			'insert into profiles("userId",suspended) values($1,true)',
			[person.id],
		);
		await expect(attempt(person.email)).rejects.toThrow("is suspended");
		await database.pool.query(
			'update profiles set suspended=false,"deletedAt"=now() where "userId"=$1',
			[person.id],
		);
		await expect(attempt(person.email)).rejects.toThrow(
			"scheduled for deletion",
		);
		expect(await person.sessions()).toEqual(before);
		expect(
			await count(
				'select 1 from account_audit where "subjectId"=$1',
				person.id,
			),
		).toBe(0);
	});

	it("is a command of the local server", async () => {
		const directory = await mkdtemp(join(tmpdir(), "toolstile-reset-"));
		const local = (...args: string[]) =>
			new Promise<{ code: number | null; output: string }>((done, reject) => {
				const child = spawn(
					process.execPath,
					["scripts/local.mjs", ...args, "--data-dir", join(directory, "data")],
					{ stdio: ["ignore", "pipe", "pipe"] },
				);
				let output = "";
				child.stdout.on("data", (chunk) => (output += chunk));
				child.stderr.on("data", (chunk) => (output += chunk));
				child.once("error", reject);
				child.once("exit", (code) => done({ code, output }));
			});
		try {
			expect((await local("init")).code).toBe(0);
			const reset = await local("reset-password", "nobody@example.com");
			expect(reset.code).toBe(1);
			expect(reset.output).toContain("No account uses nobody@example.com");
			expect((await local("reset-password")).output).toContain(
				"reset-password email@example.com",
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 60_000);
});
