// @vitest-environment happy-dom
import type { ConnectorStarter } from "@toolstile/api/connectors";
import type { AccessSearch, Rules, Snapshot } from "@toolstile/api/contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@stylexjs/stylex", () => ({
	create: <T,>(value: T) => value,
	defineVars: <T,>(value: T) => value,
	keyframes: () => "",
	defaultMarker: () => ({}),
	when: { ancestor: () => ":hover" },
	props: () => ({}),
}));

import { AccessManager, agentGroups, type CatalogState } from "./AccessManager";
import { accessDraftKey, emptyRules } from "./access-rules";

(
	globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const saved: Rules = {
	...emptyRules(),
	allow: { ...emptyRules().allow, tools: ["kept"] },
	block: { ...emptyRules().block, tools: ["drop"] },
};
const data: Snapshot = {
	user: { name: "Test", email: "test@example.test", operator: false },
	connections: [
		{
			id: "c1",
			label: "Tracker",
			url: "https://tracker.example.test/mcp",
			transport: "http",
			status: "reachable",
			authentication: "headers",
			canManageAuthentication: true,
			connectorId: "example-tracker",
		},
	],
	devices: [{ id: "d1", label: "Laptop", revoked: false }],
	agents: [
		{
			id: "a1",
			label: "Writer",
			deviceId: "d1",
			revoked: false,
			expiresAt: null,
			canTest: true,
		},
	],
	grants: [{ agentId: "a1", connectionId: "c1", rules: saved }],
	activity: [],
	allAgentGrants: [],
};
const catalog: CatalogState = {
	status: "ready",
	data: {
		tools: ["read", "send", "drop", "kept", "other"],
		resources: [],
		prompts: [],
	},
	checkedAt: "2026-10-30T00:00:00.000Z",
};
const starter: ConnectorStarter = {
	id: "read",
	name: "Read items",
	description: "Find and read items.",
	allow: ["read", "drop"],
	requireApproval: ["send"],
};

let root: Root | undefined;
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	document.body.innerHTML = "";
});

async function mount(
	snapshot: Snapshot = data,
	view: AccessSearch = { server: "c1", agent: "a1" },
	catalogs: Record<string, CatalogState> = { c1: catalog },
) {
	const onViewChange = vi.fn();
	const reload = vi.fn(async () => undefined);
	const onDirtyChange = vi.fn();
	const saveGrant = vi.fn(
		async (_input: {
			agentId: string;
			connectionId: string;
			rules: Rules;
		}) => ({}),
	);
	const save = vi.fn(async (work: () => Promise<unknown>) => {
		return work().then(
			() => true,
			() => false,
		);
	});
	const loadStarters = vi.fn(async () => [starter]);
	const container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<AccessManager
				data={snapshot}
				api={{ saveGrant } as never}
				view={view}
				onViewChange={onViewChange}
				catalogs={catalogs}
				loadCatalog={() => undefined}
				busy={false}
				save={save}
				reload={reload}
				onDirtyChange={onDirtyChange}
				onSignIn={() => undefined}
				onConnectAgent={() => undefined}
				connectionAccessSummary={() => "No agent access"}
				loadStarters={loadStarters}
			/>,
		);
	});
	return {
		container,
		save,
		saveGrant,
		loadStarters,
		onDirtyChange,
		onViewChange,
		reload,
	};
}
const button = (container: HTMLElement, text: string) => {
	const found = Array.from(container.querySelectorAll("button")).find(
		(element) => element.textContent?.includes(text),
	);
	if (!found) throw new Error(`No button with “${text}”`);
	return found;
};
const mode = (container: HTMLElement, tool: string) =>
	container
		.querySelector(`[aria-label^="${tool} for Writer on Laptop:"]`)
		?.getAttribute("aria-label")
		?.split(": ")[1];

describe("applying a starter in the access editor", () => {
	it("only changes the draft: nothing is saved until Save changes", async () => {
		const { container, save, saveGrant, loadStarters } = await mount();
		expect(loadStarters).toHaveBeenCalledWith({
			connectorId: "example-tracker",
			url: "https://tracker.example.test/mcp",
		});
		await act(async () => button(container, "Read items").click());
		expect(save).not.toHaveBeenCalled();
		expect(saveGrant).not.toHaveBeenCalled();
		// The draft shows the starter's tools; existing access and blocks stay.
		expect(mode(container, "read")).toBe("Allowed");
		expect(mode(container, "send")).toBe("Requires approval");
		expect(mode(container, "drop")).toBe("Blocked");
		expect(mode(container, "kept")).toBe("Allowed");
		expect(mode(container, "other")).toBe("Not allowed");
		expect(container.textContent).toContain("2 changes not saved");
		expect(container.querySelector('[role="status"]')?.textContent).toContain(
			"Existing access stays as it is",
		);

		await act(async () => button(container, "Save changes").click());
		expect(save).toHaveBeenCalledTimes(1);
		expect(saveGrant).toHaveBeenCalledTimes(1);
		expect(saveGrant).toHaveBeenCalledWith({
			agentId: "a1",
			connectionId: "c1",
			rules: {
				...saved,
				allow: { ...saved.allow, tools: ["kept", "read"] },
				requireApproval: ["send"],
			},
		});
	});

	it("discarding drops the applied starter without saving", async () => {
		const { container, save, saveGrant } = await mount();
		await act(async () => button(container, "Read items").click());
		await act(async () => button(container, "Discard").click());
		expect(save).not.toHaveBeenCalled();
		expect(saveGrant).not.toHaveBeenCalled();
		expect(mode(container, "read")).toBe("Not allowed");
	});
});

describe("granting an agent access for the first time", () => {
	const fresh: Snapshot = { ...data, grants: [] };
	const summary = (container: HTMLElement) =>
		container.querySelector("[data-access-summary]")?.textContent;
	const callout = (container: HTMLElement) =>
		container.querySelector(
			'section[aria-label="Access for Writer on Tracker"]',
		);

	it("stages every listed tool as Allowed and saves only on Save changes", async () => {
		const { container, save, saveGrant } = await mount(fresh);
		expect(callout(container)?.textContent).toContain(
			"Writer can’t use Tracker yet.",
		);
		expect(
			container.querySelector('section[aria-label="Unsaved access changes"]'),
		).toBeNull();
		await act(async () =>
			button(container, "Allow all 5 Tracker tools for Writer").click(),
		);
		expect(save).not.toHaveBeenCalled();
		expect(saveGrant).not.toHaveBeenCalled();
		for (const tool of ["read", "send", "drop", "kept", "other"])
			expect(mode(container, tool)).toBe("Allowed");
		// The band stays, reports the draft and offers Save where the first button was.
		expect(callout(container)?.textContent).toContain(
			"5 of 5 Tracker tools set to Allowed for Writer. Not saved yet.",
		);
		expect(document.activeElement?.textContent).toContain("Not saved yet.");
		expect(
			container.querySelector('section[aria-label="Unsaved access changes"]')
				?.textContent,
		).toContain("5 changes not saved");
		expect(
			Array.from(container.querySelectorAll("button")).filter(
				(element) => element.textContent === "Save changes",
			),
		).toHaveLength(2);

		await act(async () =>
			Array.from(callout(container)?.querySelectorAll("button") ?? [])
				.find((element) => element.textContent === "Save changes")
				?.click(),
		);
		expect(saveGrant).toHaveBeenCalledTimes(1);
		expect(saveGrant).toHaveBeenCalledWith({
			agentId: "a1",
			connectionId: "c1",
			rules: {
				...emptyRules(),
				allow: {
					...emptyRules().allow,
					tools: ["read", "send", "drop", "kept", "other"],
				},
			},
		});
	});

	it("words a mixed draft truthfully", async () => {
		const { container } = await mount(fresh);
		await act(async () =>
			button(container, "Allow all 5 Tracker tools for Writer").click(),
		);
		const trigger = container.querySelector<HTMLElement>(
			'[aria-label^="send for Writer on Laptop:"]',
		);
		await act(async () => trigger?.click());
		const approval = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
		).find((item) => item.textContent?.startsWith("Require approval"));
		await act(async () => approval?.click());
		expect(callout(container)?.textContent).toContain(
			"5 of 5 Tracker tools set for Writer: 4 allowed, 1 requires approval. Not saved yet.",
		);
	});

	it("says the open connection has unsaved changes until they are discarded", async () => {
		const { container, onDirtyChange } = await mount(fresh);
		expect(summary(container)).toContain("No agent access · 5 tools");
		await act(async () =>
			button(container, "Allow all 5 Tracker tools for Writer").click(),
		);
		expect(summary(container)).toContain("Unsaved changes · 5 tools");
		expect(onDirtyChange).toHaveBeenLastCalledWith(true);
		await act(async () => button(container, "Discard").click());
		expect(summary(container)).toContain("No agent access · 5 tools");
		expect(onDirtyChange).toHaveBeenLastCalledWith(false);
		expect(callout(container)?.textContent).toContain(
			"Writer can’t use Tracker yet.",
		);
	});

	it("shows the device default without opening manual entry", async () => {
		const { container } = await mount();
		const toggle = button(container, "More options");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		await act(async () => toggle.click());
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		await act(async () => toggle.click());
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		// Device changes update the default band directly.
		await act(async () =>
			container
				.querySelector<HTMLElement>(
					'[aria-label="Change access for every agent on Laptop"]',
				)
				?.click(),
		);
		const everything = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		).find((item) => item.textContent === "Allow everything for each agent");
		expect(everything).toBeDefined();
		await act(async () => everything?.click());
		expect(container.textContent).toContain(
			"New capabilities allowed by default",
		);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
	});
});

describe("Access scopes", () => {
	const group: Snapshot = {
		...data,
		connections: [
			...data.connections,
			{ ...data.connections[0], id: "c2", label: "Other" },
		],
		agents: [
			...data.agents,
			...["a2", "revoked", "expired"].map((id) => ({
				...data.agents[0],
				id,
				revoked: id === "revoked",
				expiresAt: id === "expired" ? "2000-01-01T00:00:00Z" : null,
			})),
		],
	};
	const catalogs = {
		c1: catalog,
		c2: {
			...catalog,
			data: { ...catalog.data, tools: ["send", "other_server_only"] },
		},
	};
	it("keeps the draft on the displayed fallback connection only in single mode", () => {
		const key = (view: AccessSearch) => accessDraftKey(view, group.connections);
		expect(key({ server: "gone" })).toBe(
			key({ server: "c1", agent: "a2", toolStatus: "off" }),
		);
		expect(key({ server: "gone" })).not.toBe(key({ server: "c2" }));
		expect(key({ server: "gone", agent: "all" })).not.toBe(
			key({ server: "c1", agent: "all" }),
		);
	});
	it.each([
		[
			{ server: "gone", agent: "all" },
			"Select an MCP connection",
			"Tracker",
			"c1",
		],
		[{ server: "all", agent: "gone" }, "Select an agent", "Writer", "a1"],
	] as const)(
		"allows reselecting the sole remaining target for %o",
		async (view, prompt, label, id) => {
			const { container, onViewChange } = await mount(data, view);
			expect(container.textContent).toContain("select again");
			await act(async () => button(container, prompt).click());
			const option = Array.from(
				document.querySelectorAll<HTMLElement>('[role="option"]'),
			).find((item) => item.textContent?.includes(label));
			expect(option).toBeTruthy();
			await act(async () => option?.click());
			expect(onViewChange).toHaveBeenCalledWith({
				...view,
				[view.server === "gone" ? "server" : "agent"]: id,
			});
		},
	);
	it("does not offer bulk scope without active agents", async () => {
		const inactive = { ...data, agents: group.agents.slice(2) };
		expect(agentGroups(inactive)).toHaveLength(0);
		const { container } = await mount(inactive, { server: "c1" });
		for (const name of ["MCP connection", "Agent and device"]) {
			const trigger = container.querySelector<HTMLButtonElement>(
				`[aria-label="${name}"]`,
			);
			await act(async () => trigger?.click());
			const all = Array.from(document.querySelectorAll('[role="option"]')).find(
				(item) => item.textContent?.startsWith("All "),
			);
			expect(all?.getAttribute("aria-disabled")).toBe("true");
			await act(async () => trigger?.click());
		}
	});
	it("keeps active agents without device details while excluding revoked devices", () => {
		const groups = agentGroups({
			...group,
			devices: [{ ...data.devices[0], revoked: true }],
			agents: [
				...group.agents,
				{ ...data.agents[0], id: "other", deviceId: "unknown" },
			],
		});
		expect(groups.flatMap((g) => g.agents.map((a) => a.id))).toEqual(["other"]);
	});
	it("uses themed selectors and keeps the permission filter in the view", async () => {
		const { container, onViewChange } = await mount(data, {
			server: "c1",
			agent: "a1",
			toolStatus: "blocked",
		});
		expect(container.querySelector("select")).toBeNull();
		expect(container.querySelectorAll('[role="combobox"]')).toHaveLength(2);
		expect(container.querySelectorAll("[data-capability-name]")).toHaveLength(
			1,
		);
		expect(mode(container, "drop")).toBe("Blocked");
		await act(async () => button(container, "Off 3").click());
		expect(onViewChange).toHaveBeenCalledWith({
			server: "c1",
			agent: "a1",
			toolStatus: "off",
		});
	});
	it.each([
		["all", "a1", ["c1/a1", "c2/a1"]],
		["c1", "all", ["c1/a1", "c1/a2"]],
		["all", "all", ["c1/a1", "c1/a2", "c2/a1", "c2/a2"]],
	] as const)(
		"stages only matching tools for %s / %s",
		async (server, agent, pairs) => {
			const { container, saveGrant, onDirtyChange } = await mount(
				group,
				{ server, agent, query: "send" },
				catalogs,
			);
			const ask = container.querySelector<HTMLButtonElement>(
				'[aria-label^="Require approval for matching tools"]',
			);
			expect(ask).toBeTruthy();
			await act(async () => ask?.click());
			expect(onDirtyChange).toHaveBeenLastCalledWith(true);
			expect(saveGrant).not.toHaveBeenCalled();
			await act(async () => button(container, "Discard").click());
			expect(saveGrant).not.toHaveBeenCalled();
			await act(async () => ask?.click());
			await act(async () => button(container, "Save changes").click());
			expect(
				saveGrant.mock.calls.map(([g]) => g.connectionId + "/" + g.agentId),
			).toEqual(pairs);
			for (const [g] of saveGrant.mock.calls)
				expect(g.rules).toEqual({
					...(g.connectionId === "c1" && g.agentId === "a1"
						? saved
						: emptyRules()),
					requireApproval: ["send"],
				});
			expect(onDirtyChange).toHaveBeenLastCalledWith(false);
		},
	);
	it("keeps identically named tools scoped to their connection, and honors Everyone blocks", async () => {
		const blocked = emptyRules();
		blocked.block.tools.push("send");
		const { container, saveGrant } = await mount(
			{ ...group, allAgentGrants: [{ connectionId: "c1", rules: blocked }] },
			{ server: "all", agent: "all" },
			catalogs,
		);
		for (const name of ["Tracker", "Other"]) {
			const action = container.querySelector<HTMLButtonElement>(
				'[aria-label="Allow for selected agents (' + name + ' / send)"]',
			);
			expect(action).toBeTruthy();
			await act(async () => action?.click());
		}
		await act(async () => button(container, "Save changes").click());
		expect(saveGrant.mock.calls.map(([g]) => g.connectionId)).toEqual([
			"c2",
			"c2",
		]);
	});
	it("does not silently skip unavailable catalogs in a cross-connection change", async () => {
		const { container } = await mount(
			group,
			{ server: "all", agent: "a1" },
			{ c1: catalog, c2: { status: "error", message: "Unavailable" } },
		);
		expect(
			container.querySelector<HTMLButtonElement>(
				'[aria-label^="Allow matching tools"]',
			)?.disabled,
		).toBe(true);
	});
	it("keeps failed and unattempted changes for retry without rewriting successful grants", async () => {
		const { container, saveGrant, reload } = await mount(
			group,
			{ server: "all", agent: "all", query: "send" },
			catalogs,
		);
		saveGrant
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce(new Error("failed"));
		await act(async () =>
			container
				.querySelector<HTMLButtonElement>(
					'[aria-label^="Allow matching tools"]',
				)
				?.click(),
		);
		await act(async () => button(container, "Save changes").click());
		expect(reload).toHaveBeenCalledOnce();
		expect(container.textContent).toContain(
			"1 already saved. 3 grants not saved",
		);
		await act(async () => button(container, "Save changes").click());
		expect(
			saveGrant.mock.calls.map(([g]) => g.connectionId + "/" + g.agentId),
		).toEqual(["c1/a1", "c1/a2", "c1/a2", "c2/a1", "c2/a2"]);
	});
});
