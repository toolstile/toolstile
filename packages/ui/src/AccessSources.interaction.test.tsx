// @vitest-environment happy-dom
import type { AccessSearch, Rules, Snapshot } from "@toolstile/api/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	click,
	findButton,
	flush,
	makeAgent,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
} from "./test-helpers";
import { AccessPage } from "./AccessPage";
import {
	type AccessSource,
	agentAccessSummaries,
	connectionAccess,
	connectionAccessLabel,
	emptyRules,
} from "./access-rules";
import { ConnectionsPage } from "./ConnectionsPage";
import { Dashboard } from "./Dashboard";
import { DevicesPage } from "./DevicesPage";

setupDomCleanup();
afterEach(() => localStorage.clear());

const names = (patch: Partial<Rules["allow"]>) => ({
	...emptyRules().allow,
	...patch,
});
const rules = (patch: Partial<Rules> = {}): Rules => ({
	...emptyRules(),
	...patch,
});
const source = (
	name: string,
	patch: Partial<Rules>,
	target: Partial<AccessSource> = {},
): AccessSource => ({
	agentId: "a1",
	connectionId: "c1",
	name,
	rules: rules(patch),
	...target,
});
const support = source("Support team", {
	allow: names({ tools: ["read", "send"] }),
});
const mixed = [
	support,
	source("Finance", {
		block: names({ tools: ["send"] }),
		requireApproval: ["drop"],
	}),
];
const direct = (own: Rules): Snapshot["grants"] => [
	{ agentId: "a1", connectionId: "c1", rules: own },
];

async function mount(
	section: "devices" | "access" | "connections",
	{
		data = makeSnapshot(),
		sources,
		view = { server: "c1", agent: "a1" },
		everyone = false,
	}: {
		data?: Snapshot;
		sources?: readonly AccessSource[];
		view?: AccessSearch;
		everyone?: boolean;
	} = {},
) {
	const saveGrant = vi.fn(async (_grant: unknown) => ({}));
	const saveAllAgentGrant = vi.fn(async (_grant: unknown) => ({}));
	const verify = async () => ({
		tools: ["read", "send", "drop"],
		resources: ["docs://a"],
		prompts: [],
	});
	const Page = {
		devices: DevicesPage,
		access: AccessPage,
		connections: ConnectionsPage,
	}[section];
	await renderDom(
		<Dashboard
			section={section}
			onNavigate={() => undefined}
			renderNavigationLink={() => null}
			modal={null}
			onDialogChange={() => undefined}
			accessView={view}
			onAccessViewChange={() => undefined}
			renderAccessLink={({ children }) => <a href="/app/access">{children}</a>}
			everyoneAccess={
				everyone
					? ({ saveAllAgentGrant, removeAllAgentGrant: vi.fn() } as never)
					: undefined
			}
			accessSources={sources}
			data={data}
			api={{ verify, saveGrant } as never}
			connectionRequests={{
				previewConnection: vi.fn(),
				connectConnector: vi.fn(),
			}}
			reload={async () => undefined}
			renderAccountMenu={() => null}
			connectionAccessSummary={(id, short) =>
				connectionAccessLabel(
					connectionAccess(data, id, undefined, sources),
					short,
				)
			}
			onSignOut={() => undefined}
		>
			<Page />
		</Dashboard>,
	);
	await flush();
	return { saveGrant, saveAllAgentGrant };
}

const text = () => document.body.textContent ?? "";
const state = (tool: string) =>
	document
		.querySelector(`[aria-label^="${tool} for Writer on Laptop:"]`)
		?.getAttribute("aria-label")
		?.split(": ")[1];
const openConnections = async () => {
	const trigger = document.querySelector(
		'[aria-label="MCP connections for Writer on Laptop"]',
	);
	if (!trigger) throw new Error("No connection list");
	await click(trigger);
	await flush();
	return document.querySelector('[role="dialog"]')?.textContent ?? "";
};

describe("access summaries with extra sources", () => {
	it("counts an agent whose access comes only from a source", () => {
		const data = makeSnapshot({
			agents: [makeAgent(), makeAgent({ id: "a2" })],
		});
		expect(agentAccessSummaries(data, "a1", [support])).toMatchObject([
			{ summary: "2 tools", sources: [{ name: "Support team" }] },
		]);
		expect(agentAccessSummaries(data, "a2", [support])).toEqual([]);
		expect(connectionAccess(data, "c1", undefined, [support])).toEqual({
			agents: 1,
			active: 2,
			allAgentRule: false,
		});
		expect(connectionAccess(data, "c1").agents).toBe(0);
	});

	it("applies block, then approval, then allow across every source", () => {
		const data = makeSnapshot({
			grants: direct(rules({ allow: names({ tools: ["send", "drop"] }) })),
			allAgentGrants: [
				{ connectionId: "c1", rules: rules({ requireApproval: ["read"] }) },
			],
		});
		expect(agentAccessSummaries(data, "a1", mixed)[0].summary).toBe(
			"2 need approval",
		);
		const blocked = source("Finance", { block: names({ tools: ["read"] }) });
		const own = makeSnapshot({
			grants: direct(rules({ allow: names({ tools: ["read"] }) })),
		});
		expect(agentAccessSummaries(own, "a1", [blocked])).toEqual([]);
		expect(connectionAccess(own, "c1", undefined, [blocked]).agents).toBe(0);
	});
});

describe("Devices page with extra sources", () => {
	it("lists access that comes only from a source and names the source", async () => {
		await mount("devices", { sources: [support] });
		expect(text()).not.toContain("Grant access");
		const list = await openConnections();
		expect(list).toContain("Tracker");
		expect(list).toContain("Includes rules from Support team");
		expect(list).toContain("2 tools");
	});

	it("leaves out what a source blocks", async () => {
		await mount("devices", {
			data: makeSnapshot({
				grants: direct(rules({ allow: names({ tools: ["send"] }) })),
			}),
			sources: mixed,
		});
		const list = await openConnections();
		expect(list).toContain("Includes rules from Support team and Finance");
		// read is allowed, drop needs approval and send is blocked.
		expect(list).toContain("2 tools");
	});

	it("offers Grant access when a source only blocks", async () => {
		await mount("devices", {
			sources: [source("Finance", { block: names({ tools: ["read"] }) })],
		});
		expect(text()).toContain("Grant access");
	});

	it("offers Grant access when no source is passed", async () => {
		await mount("devices");
		expect(text()).toContain("Grant access");
	});

	it("keeps the plain connection list for a direct grant", async () => {
		await mount("devices", {
			data: makeSnapshot({
				grants: direct(rules({ allow: names({ tools: ["read"] }) })),
			}),
		});
		const list = await openConnections();
		expect(list).toContain("Tracker");
		expect(list).not.toContain("Includes rules from");
	});
});

describe("Connections page with extra sources", () => {
	it("shows the agent a source gives access to", async () => {
		await mount("connections", { sources: [support] });
		expect(text()).toContain("1 agent");
		expect(text()).not.toContain("No agent access");
	});
});

describe("Access page with extra sources", () => {
	it("shows access that comes only from a source, read-only", async () => {
		await mount("access", { sources: [support] });
		expect(text()).not.toContain("can’t use Tracker yet");
		expect(state("read")).toBe("Allowed by Support team");
		expect(state("drop")).toBe("Not allowed");
		const section = Array.from(document.querySelectorAll("h3"))
			.find((heading) =>
				heading.textContent?.startsWith("Rules from other sources"),
			)
			?.closest("section");
		expect(section?.textContent).toContain("Support team");
		expect(section?.textContent).toContain("2 tools");
		expect(section?.textContent).toContain("Read-only");
		expect(section?.querySelector("button, input, a")).toBeNull();
		expect(document.querySelector("[data-access-summary]")?.textContent).toBe(
			"1 agent · 3 tools",
		);
	});

	it("shows what a source blocks or holds for approval over a direct grant", async () => {
		await mount("access", {
			data: makeSnapshot({
				grants: direct(rules({ allow: names({ tools: ["send", "drop"] }) })),
			}),
			sources: mixed,
		});
		expect(state("send")).toBe("Blocked by Finance");
		expect(state("drop")).toBe("Approval required by Finance");
		expect(
			document.querySelector<HTMLButtonElement>('[aria-label^="send for"]')
				?.disabled,
		).toBe(true);
		expect(text()).toContain("1 blocked");
	});

	it("names a source rather than Everyone only where the source decides", async () => {
		await mount("access", {
			everyone: true,
			data: makeSnapshot({
				allAgentGrants: [
					{
						connectionId: "c1",
						rules: rules({
							allow: names({ tools: ["read"] }),
							block: names({ tools: ["drop"] }),
						}),
					},
				],
			}),
			sources: mixed,
		});
		expect(state("read")).toBe("Allowed from Everyone");
		expect(state("send")).toBe("Blocked by Finance");
		expect(state("drop")).toBe("Blocked for every agent");
	});

	it("says which source sets the tools a first grant leaves alone", async () => {
		await mount("access", {
			sources: [source("Finance", { block: names({ tools: ["send"] }) })],
		});
		expect(text()).toContain("Writer can’t use Tracker yet.");
		expect(text()).toContain("1 set under Finance stays as set there.");
	});

	it("saves only the direct grant when one agent is edited", async () => {
		const own = rules({ allow: names({ tools: ["drop"] }) });
		const { saveGrant } = await mount("access", {
			data: makeSnapshot({ grants: direct(own) }),
			sources: [support],
		});
		const clear = document.querySelector(
			'[aria-label="Clear for every agent listed (read)"]',
		);
		if (!clear) throw new Error("No clear action");
		await click(clear);
		expect(state("read")).toBe("Blocked");
		await click(findButton(document.body, "Save changes"));
		expect(saveGrant.mock.calls).toEqual([
			[
				{
					agentId: "a1",
					connectionId: "c1",
					rules: { ...own, block: names({ tools: ["read"] }) },
				},
			],
		]);
	});

	it("saves only direct grants from a bulk edit", async () => {
		const { saveGrant } = await mount("access", {
			data: makeSnapshot({ agents: [makeAgent(), makeAgent({ id: "a2" })] }),
			sources: [
				support,
				source("Finance", { block: names({ tools: ["send"] }) }),
			],
			view: { server: "c1", agent: "all", query: "send" },
		});
		expect(text()).toContain(
			"Includes read-only rules from Support team and Finance.",
		);
		expect(text()).toContain("Mixed");
		const ask = document.querySelector(
			'[aria-label^="Require approval for matching tools"]',
		);
		if (!ask) throw new Error("No bulk action");
		await click(ask);
		await click(findButton(document.body, "Save changes"));
		// Finance blocks send for a1, so only a2 gets a grant, and it holds nothing else.
		expect(saveGrant.mock.calls).toEqual([
			[
				{
					agentId: "a2",
					connectionId: "c1",
					rules: rules({ requireApproval: ["send"] }),
				},
			],
		]);
	});

	it("keeps sources out of the Everyone rule", async () => {
		const { saveAllAgentGrant, saveGrant } = await mount("access", {
			everyone: true,
			sources: [support],
			view: { server: "c1", agent: "everyone" },
		});
		expect(text()).not.toContain("Rules from other sources");
		await click(
			document.querySelector('[aria-label^="read for every agent"]')!,
		);
		await click(
			Array.from(document.querySelectorAll('[role="menuitemradio"]')).find(
				(item) => item.textContent?.startsWith("Require approval"),
			)!,
		);
		await click(findButton(document.body, "Save changes"));
		expect(saveGrant).not.toHaveBeenCalled();
		expect(saveAllAgentGrant.mock.calls).toEqual([
			[{ connectionId: "c1", rules: rules({ requireApproval: ["read"] }) }],
		]);
	});

	it("marks full access from a source as inherited and names it", async () => {
		await mount("access", {
			sources: [source("Support team", { full: true })],
		});
		expect(text()).toContain("Inherited from Support team.");
		expect(state("read")).toBe("Allowed by Support team");
		expect(text()).toContain(
			"“Everything” allows unset tools unless Support team blocks them or requires approval.",
		);
	});

	it("names the source of resource access", async () => {
		await mount("access", {
			sources: [
				source("Support team", { allow: names({ resources: ["docs://a"] }) }),
			],
			view: { server: "c1", agent: "a1", capability: "resources" },
		});
		expect(
			document.querySelector(
				'[title="Allowed by Support team. Uncheck to block it for Writer."]',
			),
		).not.toBeNull();
	});

	it("mentions no source when none is passed", async () => {
		await mount("access");
		expect(text()).toContain("Writer can’t use Tracker yet.");
		expect(text()).not.toContain("Rules from other sources");
		expect(text()).toContain("Unset tools are not allowed.");
	});
});
