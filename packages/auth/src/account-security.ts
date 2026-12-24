import { ORPCError } from "@orpc/server";
import type { Pool } from "@toolstile/database/sql";
import type { Transaction } from "@toolstile/database/transaction";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { attemptWindow } from "./attempts";

export type AccountSecurityChange = {
	action: "password-changed" | "sessions-signed-out";
	/** The person also chose to disconnect every agent and command-line sign-in. */
	disconnectAgents: boolean;
};
type SessionActor = { userId: string; sessionId?: string };
export interface AccountSecurityOptions<A extends SessionActor> {
	pool: Pick<Pool, "query">;
	/**
	 * Runs `work` in a transaction that holds the account's fence exclusively and has checked that
	 * the account is active and the actor's session is live (liveSession), so a change cannot
	 * overlap recovery, suspension or deletion.
	 */
	transaction<T>(actor: A, work: (tx: Transaction) => Promise<T>): Promise<T>;
	/**
	 * The host's part, in the same transaction: audit the action, which must count as a
	 * session-revoking change for SessionIssuanceOptions.revokedSince; for a new password, delete
	 * pending emailed or operator-issued reset codes; with `disconnectAgents`, revoke agent access.
	 */
	changed(
		tx: Transaction,
		actor: A,
		change: AccountSecurityChange,
	): Promise<void>;
	/** Counts a current-password attempt; false refuses it. Defaults to 10 per account every
	 * 10 minutes in this process: a host with several processes supplies a shared count. */
	attempt?: (userId: string) => boolean | Promise<boolean>;
}

/**
 * Ends an account's sessions, except `keep`. Command-line sign-ins belong to a device and stay
 * unless `commandLine` is set. Codes approved for one but not used yet always end, so a session
 * that is being ended cannot leave a new sign-in behind. Call it in a fenced transaction.
 */
export async function endSessions(
	tx: Pick<Transaction, "query">,
	userId: string,
	options: { keep?: string; commandLine: boolean },
) {
	await tx.query(
		`update device_code set status='denied' where "userId"=$1 and status in ('pending','approved')`,
		[userId],
	);
	await tx.query(
		`delete from session s where s."userId"=$1 and s.id is distinct from $2::text
		and ($3::boolean or not exists (select 1 from cli_device_links l where l."sessionId"=s.id))`,
		[userId, options.keep ?? null, options.commandLine],
	);
}

const refuse = (message: string) => new ORPCError("BAD_REQUEST", { message });

/** What a signed-in person can do about their own password and sessions, behind the host's fences. */
export function createAccountSecurity<A extends SessionActor>(
	options: AccountSecurityOptions<A>,
) {
	const attempts = attemptWindow(10, 600_000);
	const attempt = options.attempt ?? ((userId) => attempts.take(userId));
	function requireSession(actor: A) {
		if (!actor.sessionId) throw new ORPCError("UNAUTHORIZED");
	}
	return {
		async changePassword(
			actor: A,
			input: {
				currentPassword: string;
				newPassword: string;
				disconnectAgents?: boolean;
			},
		) {
			requireSession(actor);
			const credential = (executor: Pick<Transaction, "query">) =>
				executor
					.query<{ password: string | null }>(
						`select password from account where "userId"=$1 and "providerId"='credential'`,
						[actor.userId],
					)
					.then(({ rows: [row] }) => row?.password);
			const stored = await credential(options.pool);
			if (!stored) throw refuse("This account signs in without a password.");
			if (!(await attempt(actor.userId)))
				throw new ORPCError("TOO_MANY_REQUESTS", {
					message: "Too many attempts. Wait a few minutes, then try again.",
				});
			if (
				!(await verifyPassword({
					hash: stored,
					password: input.currentPassword,
				}))
			)
				throw refuse("The current password is incorrect.");
			// Hashing stays outside the transaction to keep locks short; the transaction then
			// requires the password it verified to still be the stored one.
			const password = await hashPassword(input.newPassword);
			const disconnectAgents = input.disconnectAgents ?? false;
			await options.transaction(actor, async (tx) => {
				if ((await credential(tx)) !== stored)
					throw refuse(
						"Your password was changed somewhere else. Reload the page and try again.",
					);
				await tx.query(
					`update account set password=$2,"updatedAt"=clock_timestamp() where "userId"=$1 and "providerId"='credential'`,
					[actor.userId, password],
				);
				await endSessions(tx, actor.userId, {
					keep: actor.sessionId,
					commandLine: disconnectAgents,
				});
				await options.changed(tx, actor, {
					action: "password-changed",
					disconnectAgents,
				});
			});
		},
		async signOutOtherSessions(actor: A) {
			requireSession(actor);
			await options.transaction(actor, async (tx) => {
				await endSessions(tx, actor.userId, {
					keep: actor.sessionId,
					commandLine: false,
				});
				await options.changed(tx, actor, {
					action: "sessions-signed-out",
					disconnectAgents: false,
				});
			});
		},
	};
}
