// @vitest-environment happy-dom
import type { Snapshot } from "@toolstile/api/contract";
import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	click,
	makeAgent,
	makeConnection,
	makeSetupState,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
} from "./test-helpers";
import { emptyRules } from "./access-rules";
import { DashboardShell } from "./DashboardShell";
import { SetupGuide, useSetupProgress } from "./SetupGuide";
import type { SetupApi, SetupState } from "./setup-contract";

setupDomCleanup();
afterEach(() => vi.useRealTimers());

const signedIn = makeAgent({ id: "signed-in", label: "Claude Code" });
const snap = (agents: Snapshot["agents"], grants: Snapshot["grants"] = []) =>
	makeSnapshot({
		connections: [
			makeConnection({
				label: "deepwiki.com",
				url: "https://mcp.deepwiki.com/mcp",
			}),
		],
		devices: [],
		agents,
		grants,
	});
const waiting = makeSetupState({
	step: "agent",
	connectionId: "c1",
	completed: {
		connect: true,
		agent: false,
		access: false,
		verify: false,
		call: false,
	},
});
const verified: SetupState = {
	...waiting,
	step: "verify",
	agentId: "signed-in",
	completed: {
		connect: true,
		agent: true,
		access: true,
		verify: true,
		call: false,
	},
	verifiedAt: "2026-10-28T00:00:00.000Z",
};
const firstCall = {
	id: "act-1",
	target: "ask_wiki_question",
	createdAt: "2026-10-28T00:01:00.000Z",
	failed: false,
};
const called: SetupState = {
	...verified,
	completed: { ...verified.completed, call: true },
	firstCall,
};
const grantedSnap = () =>
	snap(
		[signedIn],
		[
			{
				agentId: "signed-in",
				connectionId: "c1",
				version: "v1",
				rules: { ...emptyRules(), full: true },
			},
		],
	);

const makeApi = (overrides: Partial<SetupApi> = {}): SetupApi => ({
	setupStatus: vi.fn(async () => called),
	setupAgents: vi.fn(async () => ({ agentIds: [] })),
	saveSetup: vi.fn(),
	verifySetup: vi.fn(),
	setupFirstCall: vi.fn(async () => ({ firstCall: null })),
	...overrides,
});
const baseProps = (state: SetupState, api: SetupApi, data = grantedSnap()) => ({
	state,
	api,
	data,
	endpoint: "https://toolstile.example/mcp",
	onState: () => undefined,
	onDialog: () => undefined,
	onConfigureAccess: () => undefined,
	onDone: () => undefined,
});
const skipBtn = (el: ParentNode) =>
	el.querySelector<HTMLButtonElement>(
		'button[aria-label="Skip setup for now"]',
	);
const btnStarting = (el: ParentNode, prefix: string) =>
	[...el.querySelectorAll("button")].find((b) =>
		b.textContent?.startsWith(prefix),
	);

describe("guided setup waiting for an agent", () => {
	it("reloads while step 2 waits, advances when a new agent signs in, and stops polling", async () => {
		vi.useFakeTimers();
		let data = snap([]);
		let state = waiting;
		let finishReload: () => void = () => undefined;
		const reload = vi.fn(() => new Promise<void>((r) => (finishReload = r)));
		const saveSetup = vi.fn<SetupApi["saveSetup"]>(async (input) => ({
			...state,
			step: input.step,
			agentId: input.agentId,
			completed: { ...state.completed, agent: !!input.agentId },
		}));
		const api = makeApi({ saveSetup });
		const node = () => (
			<SetupGuide
				{...baseProps(state, api, data)}
				reload={reload}
				onState={(next) => {
					state = next;
					renderRaw(node());
				}}
			/>
		);
		const { renderRaw } = await renderDom(node());
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
			vi.advanceTimersByTime(5000);
		});
		expect(reload).toHaveBeenCalledTimes(1);
		data = snap([signedIn]);
		await act(async () => {
			finishReload();
			renderRaw(node());
		});
		await act(async () => {
			await vi.runOnlyPendingTimersAsync();
		});
		expect(saveSetup).toHaveBeenCalledWith(
			expect.objectContaining({ agentId: "signed-in", step: "access" }),
		);
		const calls = reload.mock.calls.length;
		await act(async () => {
			vi.advanceTimersByTime(20000);
			window.dispatchEvent(new Event("focus"));
		});
		expect(reload).toHaveBeenCalledTimes(calls);
	});

	it("polls setupAgents with an existing agent selected and reloads only for a new one", async () => {
		vi.useFakeTimers();
		const existing = makeAgent({ id: "existing", label: "Laptop agent" });
		let data = snap([existing]);
		let state = waiting;
		let serverAgents = ["existing"];
		const reload = vi.fn(async () => undefined);
		const setupAgents = vi.fn(async () => ({ agentIds: serverAgents }));
		const saveSetup = vi.fn<SetupApi["saveSetup"]>(async (input) => ({
			...state,
			step: input.step,
			agentId: input.agentId,
			completed: { ...state.completed, agent: !!input.agentId },
		}));
		const api = makeApi({ setupAgents, saveSetup });
		const node = () => (
			<SetupGuide
				{...baseProps(state, api, data)}
				reload={reload}
				onState={(next) => {
					state = next;
					renderRaw(node());
				}}
			/>
		);
		const { rerender, renderRaw } = await renderDom(node());
		await act(async () => {
			await vi.runOnlyPendingTimersAsync();
		});
		expect(state.agentId).toBe("existing");
		const checks = setupAgents.mock.calls.length;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10000);
		});
		expect(setupAgents).toHaveBeenCalledTimes(checks + 2);
		expect(reload).not.toHaveBeenCalled();
		serverAgents = ["existing", "signed-in"];
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5000);
		});
		expect(reload).toHaveBeenCalledTimes(1);
		data = snap([existing, signedIn]);
		await rerender(node());
		await act(async () => {
			await vi.runOnlyPendingTimersAsync();
		});
		expect(state.step).toBe("access");
	});

	it("drops a reload that started before a save and does not poll while saving", async () => {
		const existing = makeAgent({ id: "existing", label: "Laptop agent" });
		const selected: SetupState = {
			...waiting,
			agentId: "existing",
			completed: { ...waiting.completed, agent: true },
		};
		const deferred = () => {
			let resolve!: (v: SetupState) => void;
			return {
				promise: new Promise<SetupState>((r) => (resolve = r)),
				resolve,
			};
		};
		const reloads: ReturnType<typeof deferred>[] = [];
		const saves: ReturnType<typeof deferred>[] = [];
		const api = makeApi({
			saveSetup: vi.fn(() => {
				const d = deferred();
				saves.push(d);
				return d.promise;
			}),
		});
		let shown: SetupState | null = selected;
		function Host() {
			const [setup, setSetup] = useState<SetupState | null>(selected);
			const progress = useSetupProgress(setSetup);
			shown = setup;
			const reload = async () => {
				const apply = progress.reloadStarted();
				const d = deferred();
				reloads.push(d);
				apply(await d.promise);
			};
			return setup?.status === "active" ? (
				<SetupGuide
					{...baseProps(setup, api, snap([existing]))}
					reload={reload}
					onState={progress.onState}
				/>
			) : null;
		}
		const { container } = await renderDom(<Host />);
		await act(async () => window.dispatchEvent(new Event("focus")));
		expect(reloads).toHaveLength(1);
		await click(btnStarting(container, "Continue")!);
		await act(async () => saves[0].resolve({ ...selected, step: "access" }));
		await act(async () => reloads[0].resolve(selected));
		expect(shown?.step).toBe("access");
		await click(btnStarting(container, "Back")!);
		await act(async () => saves[1].resolve(selected));
		await click(btnStarting(container, "Skip")!);
		await act(async () => window.dispatchEvent(new Event("focus")));
		expect(reloads).toHaveLength(1);
		await act(async () => saves[2].resolve({ ...selected, status: "skipped" }));
		expect(shown?.status).toBe("skipped");
	});
});

describe("guided setup access and first call", () => {
	it("shows short docked summary and full inline sentence after Configure access", async () => {
		const state: SetupState = {
			...waiting,
			step: "access",
			agentId: "signed-in",
			completed: { ...waiting.completed, agent: true },
		};
		const onConfigureAccess = vi.fn();
		const props = {
			...baseProps(state, makeApi(), snap([signedIn])),
			onConfigureAccess,
		};
		const { container, unmount } = await renderDom(
			<SetupGuide {...props} variant="docked" />,
		);
		expect(container.querySelector('[role="status"]')?.textContent).toBe(
			"Allow Claude Code to use deepwiki.com",
		);
		await click(btnStarting(container, "Configure access")!);
		expect(onConfigureAccess).toHaveBeenCalledWith("c1", "signed-in");
		expect(container.querySelector('[role="status"]')?.textContent).toBe(
			"Allow tools, then select Save changes",
		);
		unmount();
		const inline = await renderDom(<SetupGuide {...props} />);
		await click(btnStarting(inline.container, "Configure access")!);
		expect(inline.container.textContent).toContain(
			"On the Access page, allow the tools Claude Code may use, then select Save changes.",
		);
	});

	it("counts access sources passed to the dashboard shell", async () => {
		const { state, api, endpoint, onState } = baseProps(verified, makeApi());
		const { container } = await renderDom(
			<DashboardShell
				section="settings"
				destinations={{}}
				navigate={() => undefined}
				renderLink={() => null}
				dialog={{ onChange: () => undefined, onClose: () => undefined }}
				setup={{ state, api, endpoint, onState }}
				onActivityViewChange={() => undefined}
				data={snap([signedIn])}
				accessSources={[
					{
						agentId: "signed-in",
						connectionId: "c1",
						name: "Support team",
						rules: {
							...emptyRules(),
							allow: { ...emptyRules().allow, tools: ["read"] },
						},
					},
				]}
				api={{} as never}
				connectionRequests={{
					previewConnection: vi.fn(),
					connectConnector: vi.fn(),
				}}
				reload={async () => undefined}
				renderAccountMenu={() => null}
				connectionAccessSummary={() => ""}
				onSignOut={() => undefined}
			>
				{null}
			</DashboardShell>,
		);
		await click(btnStarting(container, "Show prompt")!);
		expect(document.body.textContent).toContain(
			"Claude Code can use 1 tool (read) on deepwiki.com.",
		);
	});

	it("checks access again after a failed check only when a source changes", async () => {
		const verifySetup = vi.fn<SetupApi["verifySetup"]>(async () => {
			throw new Error("The check failed.");
		});
		const api = makeApi({ verifySetup });
		const unverified: SetupState = {
			...verified,
			completed: { ...verified.completed, verify: false },
		};
		const node = (tool: string) => (
			<SetupGuide
				{...baseProps(unverified, api, snap([signedIn]))}
				accessSources={[
					{
						agentId: "signed-in",
						connectionId: "c1",
						name: "Support team",
						rules: {
							...emptyRules(),
							allow: { ...emptyRules().allow, tools: [tool] },
						},
					},
				]}
			/>
		);
		const { rerender } = await renderDom(node("read"));
		await rerender(node("read"));
		expect(verifySetup).toHaveBeenCalledTimes(1);
		await rerender(node("send"));
		expect(verifySetup).toHaveBeenCalledTimes(2);
	});

	it("offers Skip again when Finish is rejected and manages focus on first call arrival", async () => {
		const api = makeApi({
			saveSetup: vi.fn(async () => {
				throw new Error("Give access before finishing setup.");
			}),
		});
		const { container, unmount } = await renderDom(
			<SetupGuide {...baseProps(called, api)} variant="docked" />,
		);
		expect(skipBtn(container)).toBeNull();
		await click(btnStarting(container, "Finish")!);
		expect(container.textContent).toContain(
			"Give access before finishing setup.",
		);
		expect(skipBtn(container)).not.toBeNull();
		unmount();

		const quiet = makeApi();
		const next = await renderDom(
			<SetupGuide {...baseProps(verified, quiet)} variant="docked" />,
		);
		skipBtn(next.container)?.focus();
		await next.rerender(
			<SetupGuide {...baseProps(called, quiet)} variant="docked" />,
		);
		expect(document.activeElement?.textContent).toMatch(/^Finish/);
	});

	it("polls for the first call, refreshes progress, stops polling, and re-verifies on lapse", async () => {
		vi.useFakeTimers();
		let serverCall: typeof firstCall | null = null;
		const setupFirstCall = vi.fn(async () => ({ firstCall: serverCall }));
		const setupStatus = vi.fn(async () => called);
		const verifySetup = vi.fn<SetupApi["verifySetup"]>(async () => verified);
		const api = makeApi({ setupFirstCall, setupStatus, verifySetup });
		const reload = vi.fn(async () => undefined);
		let viewed: string | undefined;
		function Host() {
			const [setup, setSetup] = useState<SetupState | null>(verified);
			const progress = useSetupProgress(setSetup);
			return setup ? (
				<SetupGuide
					{...baseProps(setup, api)}
					reload={reload}
					onState={progress.onState}
					onViewCall={(id) => (viewed = id)}
				/>
			) : null;
		}
		const { container, unmount } = await renderDom(<Host />);
		expect(btnStarting(container, "Finish")?.disabled).toBe(true);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(8000);
		});
		expect(setupFirstCall).toHaveBeenCalledTimes(2);
		serverCall = firstCall;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(4000);
		});
		expect(setupStatus).toHaveBeenCalledTimes(1);
		expect(reload).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("First call received.");
		await click(btnStarting(container, "View in Activity")!);
		expect(viewed).toBe("act-1");
		unmount();

		let lapsed: SetupState = {
			...verified,
			completed: { ...verified.completed, verify: false },
		};
		const node = () => (
			<SetupGuide
				{...baseProps(lapsed, api)}
				onState={(next) => {
					lapsed = next;
					r.renderRaw(node());
				}}
			/>
		);
		const r = await renderDom(node());
		expect(verifySetup).toHaveBeenCalledWith({
			connectionId: "c1",
			agentId: "signed-in",
		});
		await act(async () => undefined);
		expect(lapsed.completed.verify).toBe(true);
	});
});
