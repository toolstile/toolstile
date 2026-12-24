// @vitest-environment happy-dom
import { act, type ReactNode, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
	click,
	findButton,
	flush,
	hasButton,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
	typeInto,
} from "../../../packages/ui/src/test-helpers";
import { ActivityPanel } from "../../../packages/ui/src/ActivityPanel";
import { type AccountAction, AccountPanel } from "./AccountPanel";
import { OperatorPanel } from "./OperatorPanel";

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => () => undefined,
	useSearch: () => 1,
}));
setupDomCleanup();
afterEach(() => vi.restoreAllMocks());

const accountStatus = {
	recoveryCodesRemaining: 8,
	providers: ["github"],
	recoveryWindowDays: 7,
};
const debugStatus = {
	activityRetentionDays: 30,
	payloadRetentionHours: 24,
	sessions: [],
	payloads: [],
};

it("opens account security and debug capture in either order", async () => {
	const account = (
		<AccountPanel
			api={{ accountStatus: async () => accountStatus } as never}
			userId="user-1"
			onSelect={() => undefined}
		/>
	);
	const debug = (
		<ActivityPanel
			data={makeSnapshot()}
			api={{ debugStatus: async () => debugStatus } as never}
			view={{ tab: "debug" }}
			onViewChange={() => undefined}
			debug={{ onSelectPayload: () => undefined }}
			onNavigate={() => undefined}
		/>
	);
	const visit = async (view: { rerender(node: ReactNode): unknown }) => {
		await view.rerender(account);
		await flush();
		expect(document.body.textContent).toContain("8 unused");
		await view.rerender(null);
		await view.rerender(debug);
		await flush();
		expect(document.body.textContent).toContain("Activity kept 30 days");
		await view.rerender(null);
	};
	const view = await renderDom(null);
	await visit(view);
	await visit(view);
});

it("keeps saved instance settings on screen when only the reload fails", async () => {
	const settings = {
		registrationPolicy: "invite-only",
		allowPrivateNetwork: false,
		recoveryWindowDays: 7,
	};
	const instanceSettings = vi.fn(async () => settings);
	const api = {
		operatorUsers: async () => [],
		operatorInvitations: async () => [],
		instanceSettings,
		saveInstanceSettings: vi.fn(async () => undefined),
	};
	const { container } = await renderDom(
		<OperatorPanel
			api={api as never}
			email="test@example.test"
			view="instance"
		/>,
	);
	await flush();
	const days = () =>
		container.querySelector<HTMLInputElement>("#recovery-window");
	await typeInto(days() as HTMLInputElement, "9");
	instanceSettings.mockRejectedValue(new Error("The server is restarting."));
	await act(async () => {
		container
			.querySelector("form")
			?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	await flush();
	await flush();
	expect(container.textContent).toContain("Instance settings saved.");
	expect(container.textContent).toContain("The server is restarting.");
	expect(days()?.value).toBe("9");

	instanceSettings.mockResolvedValue({ ...settings, recoveryWindowDays: 9 });
	await click(findButton(container, "Try again"));
	await flush();
	expect(container.textContent).not.toContain("The server is restarting.");
	expect(days()?.value).toBe("9");
});

it("offers a password change only to an account with a password", async () => {
	const changePassword = vi.fn(async (_input: unknown) => ({ ok: true }));
	const signOutOtherSessions = vi.fn(async () => ({ ok: true }));
	const onAgentsDisconnected = vi.fn();
	function Panel({ providers }: { providers: string[] }) {
		const [action, setAction] = useState<AccountAction>();
		return (
			<AccountPanel
				api={
					{
						accountStatus: async () => ({
							...accountStatus,
							identifier: "owner@example.test",
							providers,
						}),
						changePassword,
						signOutOtherSessions,
					} as never
				}
				userId={providers.join()}
				action={action}
				onSelect={setAction}
				onAgentsDisconnected={onAgentsDisconnected}
			/>
		);
	}
	const view = await renderDom(<Panel providers={["github"]} />);
	await flush();
	expect(hasButton(view.container, "Change password")).toBe(false);
	await click(findButton(view.container, "Sign out other browsers"));
	await flush();
	expect(signOutOtherSessions).toHaveBeenCalledOnce();
	expect(view.container.textContent).toContain(
		"Other browsers are signed out.",
	);

	await view.rerender(null);
	await view.rerender(<Panel providers={["github", "credential"]} />);
	await flush();
	await click(findButton(view.container, "Change password"));
	const field = (name: string) =>
		view.container.querySelector<HTMLInputElement>(
			`input[name="${name}"]`,
		) as HTMLInputElement;
	const submit = async () => {
		await act(async () => {
			view.container
				.querySelector("form")
				?.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		});
		await flush();
	};
	await typeInto(field("currentPassword"), "wrong-password");
	await typeInto(field("newPassword"), "a-new-password");
	changePassword.mockRejectedValueOnce(
		new Error("The current password is incorrect."),
	);
	await submit();
	expect(view.container.textContent).toContain(
		"The current password is incorrect.",
	);

	await typeInto(field("currentPassword"), "current-password");
	await submit();
	expect(changePassword).toHaveBeenLastCalledWith({
		currentPassword: "current-password",
		newPassword: "a-new-password",
		disconnectAgents: false,
	});
	expect(view.container.querySelector("form")).toBeNull();
	expect(view.container.textContent).toContain(
		"Password changed. Other browsers are signed out.",
	);
	expect(onAgentsDisconnected).not.toHaveBeenCalled();

	await click(findButton(view.container, "Change password"));
	await click(
		view.container.querySelector('input[type="checkbox"]') as HTMLElement,
	);
	await submit();
	expect(changePassword).toHaveBeenLastCalledWith(
		expect.objectContaining({ disconnectAgents: true }),
	);
	expect(onAgentsDisconnected).toHaveBeenCalledOnce();
});
