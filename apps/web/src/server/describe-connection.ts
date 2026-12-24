import type { Rules } from "@toolstile/api/contract";
import type { connections } from "@toolstile/database";
import type { LocalCommand, ToolReview, Upstream } from "@toolstile/gateway";
import type { localCommands } from "./schema";

/** Every stored row that decides what a connection is and who it acts as. All are required,
 * so a reader that leaves one out does not compile. */
export interface ConnectionRows {
	connection: typeof connections.$inferSelect;
	/** What a local command runs; null for a remote server. */
	local: typeof localCommands.$inferSelect | null;
	oauthGrantId: string | null;
	/** The agent's own rules, then the owner's All-agent rules. */
	rules: Rules | null;
	allRules: Rules | null;
}
/**
 * The connection as the gateway sees it. Agent requests and approval checks both build it
 * here, so an approval is always compared with exactly what would run. Secrets are decrypted
 * only here, on the server.
 */
export function describeConnection(
	box: { decrypt<T>(value: string): T },
	row: ConnectionRows,
	toolReview: ToolReview | undefined,
) {
	const { connection, local } = row;
	return {
		...connection,
		command: local
			? ({
					command: local.command,
					args: local.args,
					env: box.decrypt(local.encryptedEnv),
				} satisfies LocalCommand)
			: undefined,
		toolReview,
		identityKey: row.oauthGrantId ?? connection.encryptedHeaders,
		headers: box.decrypt<Record<string, string>>(connection.encryptedHeaders),
		rules: [row.rules, row.allRules].filter((rule): rule is Rules => !!rule),
	} satisfies Upstream;
}
