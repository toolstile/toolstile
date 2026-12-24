import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "@toolstile/database/sql";
import { createAccountService } from "../src/server/accounts";
import { type Terminal, withTerminal } from "./prompt";

/** The query surface shared by a `pg` pool and the embedded database pool. */
type Queryable = {
	query(sql: string, params: unknown[]): Promise<{ rowCount: number | null }>;
};

/** Create or renew the invitation for an email and return its 24-hour link. */
export async function inviteUser(pool: Queryable, email: string, url: string) {
	if (!email?.includes("@"))
		throw new Error("bootstrap requires an email address");
	const origin = new URL(url).origin;
	const token = `ts_${randomBytes(32).toString("base64url")}`;
	const digest = createHash("sha256").update(token).digest("hex");
	await pool.query(
		'insert into invitations(id,email,"expiresAt") values($1,$2,$3) on conflict(email) do update set id=excluded.id,"expiresAt"=excluded."expiresAt"',
		[digest, email.toLowerCase(), new Date(Date.now() + 86400000)],
	);
	return `${origin}/api/auth/accept-invitation/${token}`;
}

/** Make an existing account an instance operator. */
export async function grantOperator(pool: Queryable, email: string) {
	if (!email) throw new Error("operator requires an email address");
	const result = await pool.query(
		'insert into profiles("userId",operator) select id,true from "user" where email=$1 on conflict("userId") do update set operator=true returning "userId"',
		[email.toLowerCase()],
	);
	if (!result.rowCount) throw new Error("Create the invited account first");
}

/**
 * Set a new password for an account, asked for on the terminal so that it never reaches the
 * shell history, the process arguments or a log. This is the audited emergency reset.
 */
export async function resetPassword(
	pool: Pool,
	email: string | undefined,
	terminal: Terminal = { input: process.stdin, output: process.stdout },
) {
	const address = email?.trim();
	if (!address) throw new Error("reset-password requires an email address");
	const {
		rows: [person],
	} = await pool.query<{
		id: string;
		email: string;
		suspended: boolean | null;
		deletedAt: Date | null;
	}>(
		`select u.id,u.email,p.suspended,p."deletedAt" from "user" u left join profiles p on p."userId"=u.id where lower(u.email)=lower($1)`,
		[address],
	);
	if (!person)
		throw new Error(
			`No account uses ${address}. Check the spelling; it must be the email the account signs in with.`,
		);
	if (person.deletedAt)
		throw new Error(
			`${person.email} is scheduled for deletion, so its password cannot be reset. A saved recovery code restores it.`,
		);
	if (person.suspended)
		throw new Error(
			`${person.email} is suspended. An operator must lift the suspension first.`,
		);
	const { password, disconnectAgents } = await withTerminal(
		terminal,
		async (ask) => {
			terminal.output.write(
				`Setting a new password for ${person.email}.
This signs out every browser and removes the account's recovery codes and any other sign-in method, such as Google or GitHub. Press Ctrl-C to cancel.

`,
			);
			const password = await ask("New password: ", { hidden: true });
			if (password.length < 12 || password.length > 128 || !password.trim())
				throw new Error(
					"Use a password of 12 to 128 characters, not only spaces. Nothing was changed.",
				);
			if ((await ask("New password again: ", { hidden: true })) !== password)
				throw new Error("The passwords do not match. Nothing was changed.");
			const answer = await ask(
				"Agents and command-line sign-ins keep working. Disconnect them all too? [y/N] ",
			);
			return { password, disconnectAgents: /^y(es)?$/i.test(answer.trim()) };
		},
	);
	await createAccountService(pool).resetPassword(
		person.id,
		"server-command",
		"Password reset with the reset-password server command",
		{ password, disconnectAgents },
	);
	terminal.output.write(
		`Password changed. Sign in as ${person.email} with the new password.
`,
	);
}
