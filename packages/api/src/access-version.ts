import { ORPCError } from "@orpc/server";
import { canonicalJson, sha256Hex } from "@toolstile/gateway";
import type { Rules } from "./contract.js";

const names = (list: readonly string[] = []) => [...new Set(list)].sort();
const lists = (kinds: Rules["allow"]) => ({
	tools: names(kinds.tools),
	resources: names(kinds.resources),
	prompts: names(kinds.prompts),
});

/**
 * Identifies one stored rule set by its content, so it needs no column. Order and repeats
 * inside a name list do not change it, because they do not change what the rules allow.
 * Fields this function does not know still count.
 */
export const accessVersion = (rules: Rules) =>
	sha256Hex(
		canonicalJson(
			{
				...rules,
				allow: lists(rules.allow),
				block: lists(rules.block),
				requireApproval: names(rules.requireApproval),
			},
			// Saved rules are already bounded by their input schema.
			{ maxBytes: Number.POSITIVE_INFINITY },
		),
	);

/**
 * Refuses a save whose edit started from other rules than the ones stored now. `stored` is
 * undefined when nothing is stored, which only a `version` of null matches. Read
 * `stored` in the transaction that writes, after taking whatever serializes writes to the same
 * rules; otherwise two saves could both pass.
 */
export function requireAccessVersion(
	stored: Rules | undefined,
	version: string | null,
) {
	if ((stored ? accessVersion(stored) : null) !== version)
		throw new ORPCError("CONFLICT", {
			message:
				"This access changed after you started editing, so your change was not saved. Review the current access, then save again.",
		});
}
