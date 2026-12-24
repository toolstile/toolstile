// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
	click,
	findButton,
	flush,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
	typeInto,
} from "../../../packages/ui/src/test-helpers";
import { ActivityPanel } from "../../../packages/ui/src/ActivityPanel";
import { AccountPanel } from "./AccountPanel";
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
