// @vitest-environment happy-dom
import type { ConnectorStarter } from "@toolstile/api/connectors";
import type { AccessSearch, Rules, Snapshot } from "@toolstile/api/contract";
import { describe, expect, it, vi } from "vitest";
import {
	click,
	makeAgent,
	makeConnection,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
} from "./test-helpers";
import { AccessManager, agentGroups, type CatalogState } from "./AccessManager";
import { accessDraftKey, emptyRules } from "./access-rules";

setupDomCleanup();

const saved: Rules = {
	...emptyRules(),
	allow: { ...emptyRules().allow, tools: ["kept"] },
	block: { ...emptyRules().block, tools: ["drop"] },
};
const data = makeSnapshot({
	connections: [makeConnection({ connectorId: "example-tracker" })],
	grants: [{ agentId: "a1", connectionId: "c1", version: "v1", rules: saved }],
});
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
			from: { agentId: string; connectionId: string; version: string | null };
			rules: Rules;
		}) => ({}),
	);
	const save = vi.fn((work: () => Promise<unknown>) =>
		work().then(
			() => true,
			() => false,
		),
	);
	const loadStarters = vi.fn(
		async (_connection: { connectorId?: string | null; url: string }) => [
			starter,
		],
	);
	const { container, rerender } = await renderDom(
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
	return {
		container,
		rerender,
		save,
		saveGrant,
		loadStarters,
		onDirtyChange,
		onViewChange,
		reload,
	};
}

const btn = (container: ParentNode, text: string) => {
	const found = Array.from(container.querySelectorAll("button")).find((el) =>
		el.textContent?.includes(text),
	);
	if (!found) throw new Error(`No button with "${text}"`);
	return found;
};
const mode = (container: HTMLElement, tool: string) =>
	container
		.querySelector(`[aria-label^="${tool} for Writer on Laptop:"]`)
		?.getAttribute("aria-label")
		?.split(": ")[1];

describe("AccessManager interactions", () => {
	it("stages starters in draft, discards cleanly, and saves only on Save changes", async () => {
		const { container, save, saveGrant, loadStarters, rerender } =
			await mount();
		expect(loadStarters).toHaveBeenCalledTimes(1);
		expect(loadStarters).toHaveBeenCalledWith({
			connectorId: "example-tracker",
			url: "https://tracker.example.test/mcp",
		});
		// Re-rendering with a fresh inline loadStarters callback must not re-fetch.
		await rerender(
			<AccessManager
				data={data}
				api={{ saveGrant } as never}
				view={{ server: "c1" }}
				onViewChange={() => undefined}
				catalogs={{ c1: catalog }}
				loadCatalog={() => undefined}
				busy={false}
				save={save}
				reload={async () => undefined}
				onDirtyChange={() => undefined}
				onSignIn={() => undefined}
				onConnectAgent={() => undefined}
				connectionAccessSummary={() => ""}
				loadStarters={(connection) => loadStarters(connection)}
			/>,
		);
		expect(loadStarters).toHaveBeenCalledTimes(1);
		await click(btn(container, "Read items"));
		expect(save).not.toHaveBeenCalled();
		expect(mode(container, "read")).toBe("Allowed");
		expect(mode(container, "send")).toBe("Requires approval");
		expect(mode(container, "drop")).toBe("Blocked");
		expect(container.textContent).toContain("2 changes not saved");

		await click(btn(container, "Discard"));
		expect(mode(container, "read")).toBe("Not allowed");

		await click(btn(container, "Read items"));
		await click(btn(container, "Save changes"));
		expect(saveGrant).toHaveBeenCalledWith({
			from: { agentId: "a1", connectionId: "c1", version: "v1" },
			rules: {
				...saved,
				allow: { ...saved.allow, tools: ["kept", "read"] },
				requireApproval: ["send"],
			},
		});
	});

	it("stages first-grant tools, tracks dirty state, and words mixed drafts truthfully", async () => {
		const fresh: Snapshot = { ...data, grants: [] };
		const { container, saveGrant, onDirtyChange } = await mount(fresh);
		const callout = () =>
			container.querySelector(
				'section[aria-label="Access for Writer on Tracker"]',
			);
		expect(callout()?.textContent).toContain("Writer can’t use Tracker yet.");
		await click(btn(container, "Allow all 5 Tracker tools for Writer"));
		expect(onDirtyChange).toHaveBeenLastCalledWith(true);
		expect(callout()?.textContent).toContain(
			"5 of 5 Tracker tools set to Allowed",
		);

		await click(
			container.querySelector('[aria-label^="send for Writer on Laptop:"]')!,
		);
		const approval = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
		).find((item) => item.textContent?.startsWith("Require approval"))!;
		await click(approval);
		expect(callout()?.textContent).toContain("4 allowed, 1 requires approval");

		await click(btn(container, "Discard"));
		expect(onDirtyChange).toHaveBeenLastCalledWith(false);
		await click(btn(container, "Allow all 5 Tracker tools for Writer"));
		await click(btn(callout()!, "Save changes"));
		expect(saveGrant).toHaveBeenCalledTimes(1);
	});

	it("toggles More options and updates device default without opening manual entry", async () => {
		const { container } = await mount();
		const toggle = btn(container, "More options");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		await click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		await click(toggle);
		await click(
			container.querySelector(
				'[aria-label="Change access for every agent on Laptop"]',
			)!,
		);
		const everything = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		).find((item) => item.textContent === "Allow everything for each agent")!;
		await click(everything);
		expect(container.textContent).toContain(
			"New capabilities allowed by default",
		);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
	});
});

describe("Access scopes and bulk edits", () => {
	const group: Snapshot = {
		...data,
		connections: [
			...data.connections,
			makeConnection({ id: "c2", label: "Other" }),
		],
		agents: [
			...data.agents,
			makeAgent({ id: "a2" }),
			makeAgent({ id: "revoked", revoked: true }),
			makeAgent({ id: "expired", expiresAt: "2000-01-01T00:00:00Z" }),
		],
	};
	const catalogs = {
		c1: catalog,
		c2: {
			...catalog,
			data: { ...catalog.data, tools: ["send", "other_server_only"] },
		},
	};

	it("handles draft keys, active agent grouping, permission filters, and missing target reselection", async () => {
		expect(accessDraftKey({ server: "gone" }, group.connections)).toBe(
			accessDraftKey(
				{ server: "c1", agent: "a2", toolStatus: "off" },
				group.connections,
			),
		);
		expect(
			accessDraftKey({ server: "gone", agent: "all" }, group.connections),
		).not.toBe(
			accessDraftKey({ server: "c1", agent: "all" }, group.connections),
		);
		const groups = agentGroups({
			...group,
			devices: [{ ...data.devices[0], revoked: true }],
			agents: [
				...group.agents,
				makeAgent({ id: "other", deviceId: "unknown" }),
			],
		});
		expect(groups.flatMap((g) => g.agents.map((a) => a.id))).toEqual(["other"]);

		const { container, onViewChange } = await mount(data, {
			server: "c1",
			agent: "a1",
			toolStatus: "blocked",
		});
		expect(container.querySelector("select")).toBeNull();
		expect(container.querySelectorAll("[data-capability-name]")).toHaveLength(
			1,
		);
		await click(btn(container, "Off 3"));
		expect(onViewChange).toHaveBeenCalledWith({
			server: "c1",
			agent: "a1",
			toolStatus: "off",
		});
	});

	it("picks the device and the agent separately", async () => {
		const picker = (container: HTMLElement, label: string) =>
			container.querySelector(`[aria-label="${label}"]`)?.textContent;
		const single = await mount();
		expect(picker(single.container, "Device")).toBeUndefined();
		expect(picker(single.container, "Agent")).toContain("Writer");
		single.container.remove();

		const twoDevices: Snapshot = {
			...data,
			devices: [...data.devices, { id: "d2", label: "Runner", revoked: false }],
			agents: [...data.agents, makeAgent({ id: "b1", deviceId: "d2" })],
		};
		const { container } = await mount(twoDevices, {
			server: "c1",
			agent: "b1",
		});
		expect(picker(container, "Device")).toContain("Runner");
		expect(picker(container, "Agent")).toContain("Writer");
		expect(picker(container, "Agent")).not.toContain("·");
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
			)!;
			await click(ask);
			expect(onDirtyChange).toHaveBeenLastCalledWith(true);
			await click(btn(container, "Save changes"));
			expect(
				saveGrant.mock.calls.map(
					([g]) => `${g.from.connectionId}/${g.from.agentId}`,
				),
			).toEqual(pairs);
			expect(onDirtyChange).toHaveBeenLastCalledWith(false);
		},
	);

	it("honors Everyone blocks, disables unavailable catalogs, and retries only unsaved grants", async () => {
		const blocked = emptyRules();
		blocked.block.tools.push("send");
		const m1 = await mount(
			{
				...group,
				allAgentGrants: [{ connectionId: "c1", version: "v1", rules: blocked }],
			},
			{ server: "all", agent: "all" },
			catalogs,
		);
		for (const name of ["Tracker", "Other"])
			await click(
				m1.container.querySelector(
					`[aria-label="Allow for selected agents (${name} / send)"]`,
				)!,
			);
		await click(btn(m1.container, "Save changes"));
		expect(m1.saveGrant.mock.calls.map(([g]) => g.from.connectionId)).toEqual([
			"c2",
			"c2",
		]);

		const m2 = await mount(
			group,
			{ server: "all", agent: "a1" },
			{ c1: catalog, c2: { status: "error", message: "Unavailable" } },
		);
		expect(
			m2.container.querySelector<HTMLButtonElement>(
				'[aria-label^="Allow matching tools"]',
			)?.disabled,
		).toBe(true);

		const m3 = await mount(
			group,
			{ server: "all", agent: "all", query: "send" },
			catalogs,
		);
		m3.saveGrant
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce(new Error("failed"));
		await click(
			m3.container.querySelector('[aria-label^="Allow matching tools"]')!,
		);
		await click(btn(m3.container, "Save changes"));
		expect(m3.reload).toHaveBeenCalledOnce();
		expect(m3.container.textContent).toContain(
			"1 already saved. 3 grants not saved",
		);
		await click(btn(m3.container, "Save changes"));
		expect(
			m3.saveGrant.mock.calls.map(
				([g]) => `${g.from.connectionId}/${g.from.agentId}`,
			),
		).toEqual(["c1/a1", "c1/a2", "c1/a2", "c2/a1", "c2/a2"]);
	});
});
