import * as stylex from "@stylexjs/stylex";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Rules } from "@toolstile/api/contract";
import {
	changedNames,
	ownEntry,
	type RulesEdit,
	type RulesEdits,
	reapplyChanges,
	type StoredRules,
	sameRules,
	settleEdits,
} from "./access-rules";
import { controls } from "./Control.styles";
import { Notice } from "./Primitives";
import { space } from "./tokens.stylex";

/**
 * Unsaved access edits. Each one remembers the stored rules it started from, and saving sends
 * their version, so the server can refuse to replace rules this page never showed. When newer
 * access loads, edits it conflicts with are set aside; nothing puts them back but `restore`.
 */
export function useAccessEdits(
	stored: (target: string) => StoredRules | undefined,
) {
	const [draft, setDraft] = useState<RulesEdits>({});
	const [aside, setAside] = useState<RulesEdits>({});
	const [saving, setSaving] = useState(false);
	// A save in progress settles its own edits when it ends.
	const settled = saving ? null : settleEdits(draft, aside, stored);
	if (settled) {
		setDraft(settled.draft);
		setAside(settled.aside);
	}
	function put(target: string, change: (rules: Rules) => Rules) {
		const now = stored(target);
		if (!now) return;
		setDraft((previous) => {
			const { [target]: edit, ...rest } = previous;
			const base = edit?.base ?? now;
			const rules = change(edit?.rules ?? now.rules);
			return sameRules(rules, base.rules)
				? rest
				: { ...rest, [target]: { base, rules } };
		});
	}
	return {
		draft,
		aside,
		edit: put,
		discard: () => setDraft({}),
		discardAside: () => setAside({}),
		/** Puts the edits set aside back over the current access, still unsaved. */
		restore() {
			for (const [target, { base, rules }] of Object.entries(aside))
				put(target, (current) => reapplyChanges(base.rules, rules, current));
			setAside(
				Object.fromEntries(
					Object.entries(aside).filter(([target]) => !stored(target)),
				),
			);
		},
		/**
		 * Writes each edit in turn. When one fails, the access is loaded again and that edit and
		 * the ones after it stay unsaved. Returns how many were saved and whether all were.
		 */
		async save(
			run: (work: () => Promise<unknown>) => Promise<boolean>,
			write: (target: string, edit: RulesEdit) => Promise<unknown>,
			reload: () => Promise<void>,
		) {
			const left: Record<string, RulesEdit> = { ...draft };
			const total = Object.keys(left).length;
			setSaving(true);
			try {
				const done = await run(async () => {
					try {
						for (const [target, edit] of Object.entries(draft)) {
							await write(target, edit);
							delete left[target];
						}
					} catch (error) {
						await reload().catch(() => undefined);
						throw error;
					}
				});
				return { done, saved: total - Object.keys(left).length };
			} finally {
				setDraft(left);
				setSaving(false);
			}
		},
	};
}

const entryLabels = {
	allow: "Allowed",
	approval: "Requires approval",
	block: "Blocked",
	none: "Not set",
} as const;
const shownChanges = 8;

/** Edits set aside because the access they started from changed, with what to do about them. */
export function AccessChangedNotice({
	edits: { aside, restore, discardAside },
	stored,
	targetLabel,
	busy,
	onDone,
}: {
	edits: Pick<
		ReturnType<typeof useAccessEdits>,
		"aside" | "restore" | "discardAside"
	>;
	stored: (target: string) => StoredRules | undefined;
	targetLabel: (target: string) => ReactNode;
	busy: boolean;
	/** The notice and its buttons are about to go; moves focus to what stays. */
	onDone(): void;
}) {
	const targets = Object.entries(aside);
	const ref = useRef<HTMLDivElement>(null);
	// Setting edits aside can remove the save bar while its button has focus. Focus elsewhere,
	// such as in the filter, stays where it is.
	useEffect(() => {
		const { activeElement, body } = document;
		if (!activeElement || activeElement === body)
			ref.current?.focus({ preventScroll: true });
	}, [aside]);
	if (!targets.length) return null;
	const lines = targets.flatMap(([target, { base, rules }]) => {
		const now = stored(target);
		return [
			...(base.rules.full === rules.full
				? []
				: [
						{
							id: JSON.stringify([target]),
							target,
							name: "Everything",
							chosen: rules.full ? "On" : "Off",
							now: now && (now.rules.full ? "On" : "Off"),
						},
					]),
			...changedNames(base.rules, rules).map(({ kind, name }) => ({
				id: JSON.stringify([target, kind, name]),
				target,
				name,
				chosen: entryLabels[ownEntry(rules, kind, name)],
				now: now && entryLabels[ownEntry(now.rules, kind, name)],
			})),
		];
	});
	const more = lines.length - shownChanges;
	return (
		<div ref={ref} tabIndex={-1} {...stylex.props(styles.inset)}>
			<Notice tone="warning">
				<p {...stylex.props(styles.line)}>
					<strong {...stylex.props(styles.strong)}>
						This access changed after you started editing.
					</strong>{" "}
					You now see the current access. These edits are not saved:
				</p>
				<ul {...stylex.props(styles.list)}>
					{lines.slice(0, shownChanges).map((line) => (
						<li key={line.id} {...stylex.props(styles.line)}>
							{targetLabel(line.target)} · <code>{line.name}</code>: you chose{" "}
							{line.chosen}
							{line.now ? `, now ${line.now}` : null}
						</li>
					))}
					{more > 0 ? (
						<li {...stylex.props(styles.line)}>and {more} more</li>
					) : null}
				</ul>
				<div {...stylex.props(styles.actions)}>
					<button
						type="button"
						disabled={busy || targets.every(([target]) => !stored(target))}
						{...stylex.props(controls.button, controls.small)}
						onClick={() => {
							restore();
							onDone();
						}}
					>
						Restore my edits
					</button>
					<button
						type="button"
						disabled={busy}
						{...stylex.props(controls.button, controls.small, controls.quiet)}
						onClick={() => {
							discardAside();
							onDone();
						}}
					>
						Discard my edits
					</button>
					<span>Restored edits stay unsaved until you save them.</span>
				</div>
			</Notice>
		</div>
	);
}

const styles = stylex.create({
	inset: {
		marginBlock: `${space.s1} ${space.s2}`,
		marginInline: space.s3,
		flexShrink: 0,
	},
	line: { margin: 0, overflowWrap: "anywhere" },
	strong: { fontWeight: 600 },
	list: {
		marginBlock: space.s1,
		marginInline: 0,
		paddingInlineStart: space.s4,
	},
	actions: {
		display: "flex",
		alignItems: "center",
		flexWrap: "wrap",
		gap: space.s2,
	},
});
