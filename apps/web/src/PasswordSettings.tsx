import * as stylex from "@stylexjs/stylex";
import type { AccountSecurityClient } from "@toolstile/api/client";
import { CheckboxField, Notice, SettingsRow } from "@toolstile/ui";
import { controls } from "@toolstile/ui/controls";
import { space, typeScale } from "@toolstile/ui/tokens.stylex";
import { type FormEvent, useState } from "react";

const failure = (error: unknown, fallback: string) =>
	error instanceof Error ? error.message : fallback;

/** Changes the password of an account that has one. */
export function PasswordRow({
	api,
	identifier,
	open,
	onOpenChange,
	onAgentsDisconnected,
}: {
	api: AccountSecurityClient;
	/** The email the account signs in with, so password managers update the right entry. */
	identifier: string;
	open: boolean;
	onOpenChange(open: boolean): void;
	onAgentsDisconnected?(): void;
}) {
	const [disconnectAgents, setDisconnectAgents] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const show = (next: boolean) => {
		setError("");
		setNotice("");
		setDisconnectAgents(false);
		onOpenChange(next);
	};
	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const form = new FormData(event.currentTarget);
		setPending(true);
		setError("");
		try {
			await api.changePassword({
				currentPassword: String(form.get("currentPassword") ?? ""),
				newPassword: String(form.get("newPassword") ?? ""),
				disconnectAgents,
			});
		} catch (error) {
			setError(failure(error, "Unable to change the password."));
			setPending(false);
			return;
		}
		setPending(false);
		setNotice(
			disconnectAgents
				? "Password changed. Other browsers, agents and command-line sign-ins are disconnected."
				: "Password changed. Other browsers are signed out.",
		);
		onOpenChange(false);
		if (disconnectAgents) onAgentsDisconnected?.();
	}
	return (
		<SettingsRow label="Password">
			{open ? (
				<form onSubmit={submit} {...stylex.props(styles.form)}>
					<input
						type="text"
						name="username"
						autoComplete="username"
						defaultValue={identifier}
						hidden
						readOnly
					/>
					<label {...stylex.props(controls.label, styles.field)}>
						Current password
						<input
							{...stylex.props(controls.input)}
							name="currentPassword"
							type="password"
							autoComplete="current-password"
							required
							maxLength={128}
						/>
					</label>
					<label {...stylex.props(controls.label, styles.field)}>
						New password
						<input
							{...stylex.props(controls.input)}
							name="newPassword"
							type="password"
							autoComplete="new-password"
							required
							minLength={12}
							maxLength={128}
						/>
					</label>
					<p {...stylex.props(styles.text)}>
						This signs out your other browsers. Agents and command-line sign-ins
						keep working.
					</p>
					<CheckboxField
						checked={disconnectAgents}
						onCheckedChange={setDisconnectAgents}
					>
						Disconnect all my agents and command-line sign-ins too
					</CheckboxField>
					{error && <Notice tone="error">{error}</Notice>}
					<div {...stylex.props(styles.actions)}>
						<button
							{...stylex.props(controls.button, controls.primary)}
							type="submit"
							disabled={pending}
							aria-busy={pending}
						>
							{pending ? "Changing…" : "Change password"}
						</button>
						<button
							{...stylex.props(controls.button, controls.quiet)}
							type="button"
							disabled={pending}
							onClick={() => show(false)}
						>
							Cancel
						</button>
					</div>
				</form>
			) : (
				<>
					<button
						{...stylex.props(controls.button)}
						type="button"
						onClick={() => show(true)}
					>
						Change password
					</button>
					{notice && <Notice tone="success">{notice}</Notice>}
				</>
			)}
		</SettingsRow>
	);
}

/** Ends every browser session except this one. */
export function OtherBrowsersRow({ api }: { api: AccountSecurityClient }) {
	const [pending, setPending] = useState(false);
	const [result, setResult] = useState<{
		tone: "success" | "error";
		message: string;
	}>();
	async function signOut() {
		setPending(true);
		setResult(undefined);
		try {
			await api.signOutOtherSessions();
			setResult({
				tone: "success",
				message: "Other browsers are signed out.",
			});
		} catch (error) {
			setResult({
				tone: "error",
				message: failure(error, "Unable to sign out other browsers."),
			});
		} finally {
			setPending(false);
		}
	}
	return (
		<SettingsRow label="Other browsers">
			<p {...stylex.props(styles.text)}>
				Sign out everywhere except here, for example after using a shared
				computer. Agents and command-line sign-ins keep working.
			</p>
			<button
				{...stylex.props(controls.button)}
				type="button"
				disabled={pending}
				aria-busy={pending}
				onClick={() => void signOut()}
			>
				{pending ? "Signing out…" : "Sign out other browsers"}
			</button>
			{result && <Notice tone={result.tone}>{result.message}</Notice>}
		</SettingsRow>
	);
}

const styles = stylex.create({
	form: {
		display: "grid",
		gap: space.s3,
		justifyItems: "start",
		width: "100%",
		maxWidth: 320,
	},
	field: { width: "100%", margin: 0 },
	text: {
		margin: 0,
		fontSize: typeScale.size13,
		lineHeight: typeScale.leading13,
	},
	actions: { display: "flex", flexWrap: "wrap", gap: space.s2 },
});
