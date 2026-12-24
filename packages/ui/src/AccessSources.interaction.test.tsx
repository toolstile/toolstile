// @vitest-environment happy-dom
import type { ConnectorStarter } from "@toolstile/api/connectors";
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
import { writeCatalogCache } from "./catalog-cache";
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
	{ agentId: "a1", connectionId: "c1", version: "v1", rules: own },
];

async function mount(
	section: "devices" | "access" | "connections",
	{
		data = makeSnapshot(),
		sources,
		view = { server: "c1", agent: "a1" },
		everyone = false,
		starters,
	}: {
		data?: Snapshot;
		sources?: readonly AccessSource[];
		view?: AccessSearch;
		everyone?: boolean;
		starters?: ConnectorStarter[];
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
	const node = (accessView: AccessSearch) => (
		<Dashboard
			section={section}
			onNavigate={() => undefined}
			renderNavigationLink={() => null}
			modal={null}
			onDialogChange={() => undefined}
			accessView={accessView}
			onAccessViewChange={() => undefined}
			renderAccessLink={({ children }) => <a href="/app/access">{children}</a>}
			everyoneAccess={
				everyone
					? ({ saveAllAgentGrant, removeAllAgentGrant: vi.fn() } as never)
					: undefined
			}
			accessSources={sources}
			loadStarters={starters && (async () => starters)}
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
		</Dashboard>
	);
	const { rerender } = await renderDom(node(view));
	await flush();
	return {
		saveGrant,
		saveAllAgentGrant,
		/** Opens another view of the same page, keeping unsaved edits. */
		show: (next: AccessSearch) => rerender(node(next)),
	};
}

/** What a resource or prompt checkbox says about where its state comes from. */
const described = (name: string) => {
	const id = document
		.querySelector(`[aria-label="Allow ${name} for Writer on Laptop"]`)
		?.getAttribute("aria-describedby");
	return id ? document.getElementById(id)?.textContent : undefined;
};
const text = () => document.body.textContent ?? "";
const state = (tool: string) =>
	document
		.querySelector(`[aria-label^="${tool} for Writer on Laptop:"]`)
		?.getAttribute("aria-label")
		?.split(": ")[1];
/** Agent marks in the connection card's link to its access page. */
const avatars = () =>
	document.querySelector('a[href="/app/access"] > span[aria-hidden="true"]')
		?.childElementCount ?? 0;
const openMode = async (tool: string) => {
	const trigger = document.querySelector(`[aria-label^="${tool} for "]`);
	if (!trigger) throw new Error(`No mode menu for ${tool}`);
	await click(trigger);
	return (label: string) => {
		const item = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
		).find((element) => element.textContent?.startsWith(label));
		if (!item) throw new Error(`No mode "${label}"`);
		return item;
	};
};
const openConnections = async () => {
	const trigger = document.querySelector(
		'[aria-label="MCP connections for Writer on Laptop"]',
	);
	if (!trigger) throw new Error("No connection list");
	await click(trigger);
	await flush();
	return document.querySelector('[role="dialog"]')?.textContent ?? "";
};
/** Each line of the open connection list's first row, in reading order. */
const rowLines = () =>
	Array.from(
		document.querySelector('[role="dialog"] li [data-access-summary]')
			?.parentElement?.children ?? [],
		(line) => line.textContent,
	);
/** The row's access text placed "beside" the connection name or "below" it. */
const accessText = (place: "beside" | "below") =>
	document.querySelector(`[role="dialog"] li [data-access-summary="${place}"]`)
		?.textContent;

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
				{
					connectionId: "c1",
					version: "v1",
					rules: rules({ requireApproval: ["read"] }),
				},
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
		expect(accessText("below")).toBe("1 tool, 1 needs approval");
	});

	it("keeps a tool count beside the name when a source blocks one of the tools", async () => {
		await mount("devices", {
			data: makeSnapshot({
				grants: direct(rules({ allow: names({ tools: ["read", "send"] }) })),
			}),
			sources: [source("Finance", { block: names({ tools: ["send"] }) })],
		});
		await openConnections();
		expect(accessText("beside")).toBe("1 tool");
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

	it.each<[string, Partial<Rules>, string, ("beside" | "below")?]>([
		["plain full access", { full: true }, "full access"],
		[
			"full access with a named tool",
			{ full: true, allow: names({ tools: ["read"] }) },
			"full access",
		],
		[
			"full access with a block",
			{
				full: true,
				allow: names({ tools: ["read"] }),
				block: names({ tools: ["send"] }),
			},
			"full access, 1 blocked",
			"below",
		],
		[
			"full access with an approval",
			{ full: true, requireApproval: ["drop"] },
			"full access, 1 needs approval",
			"below",
		],
		[
			"full access with a block and an approval",
			{
				full: true,
				block: names({ tools: ["send"] }),
				requireApproval: ["drop"],
			},
			"full access, 1 blocked, 1 needs approval",
			"below",
		],
		["one named tool", { allow: names({ tools: ["read"] }) }, "1 tool"],
		[
			"several named tools",
			{ allow: names({ tools: ["read", "send"] }) },
			"2 tools",
		],
		[
			"a tool that needs approval beside a resource",
			{ allow: names({ resources: ["docs://a"] }), requireApproval: ["drop"] },
			"1 resource, 1 needs approval",
			"below",
		],
		[
			"only a tool that needs approval",
			{ requireApproval: ["drop"] },
			"1 needs approval",
			"below",
		],
		[
			"only a resource",
			{ allow: names({ resources: ["docs://a"] }) },
			"1 resource",
			"below",
		],
		[
			"tools and a prompt",
			{ allow: names({ tools: ["read", "send"], prompts: ["x"] }) },
			"2 tools, 1 prompt",
			"below",
		],
		[
			"a resource and prompts",
			{ allow: names({ resources: ["docs://a"], prompts: ["x", "y"] }) },
			"1 resource, 2 prompts",
			"below",
		],
	])("labels %s", async (_, own, label, place = "beside") => {
		await mount("devices", {
			data: makeSnapshot({ grants: direct(rules(own)) }),
		});
		await openConnections();
		expect(accessText(place)).toBe(label);
		expect(rowLines()).toEqual(["Tracker", label]);
	});

	it.each<[string, Partial<Rules>, string, "beside" | "below"]>([
		["short", { full: true }, "full access", "beside"],
		[
			"long",
			{
				full: true,
				block: names({ tools: ["send"] }),
				requireApproval: ["drop"],
			},
			"full access, 1 blocked, 1 needs approval",
			"below",
		],
	])(
		"reads the name, %s access and source once each, in that order",
		async (_, own, label, place) => {
			await mount("devices", {
				data: makeSnapshot({ grants: direct(rules(own)) }),
				sources: [support],
			});
			await openConnections();
			expect(accessText(place)).toBe(label);
			expect(rowLines()).toEqual([
				"Tracker",
				label,
				"Includes rules from Support team",
			]);
		},
	);

	it.each<[Partial<Rules>, string[], string, "beside" | "below"]>([
		[{ allow: names({ tools: ["read"] }) }, ["read"], "1/1 tool", "beside"],
		[
			{ allow: names({ tools: ["read"] }) },
			["read", "send"],
			"1/2 tools",
			"beside",
		],
		[
			{ allow: names({ tools: ["read", "send"] }), requireApproval: ["send"] },
			["read", "send", "drop"],
			"1 tool, 1 needs approval",
			"below",
		],
		[
			{ full: true, requireApproval: ["read"] },
			["read", "send"],
			"full access, 1 needs approval",
			"below",
		],
	])(
		"labels %j of the known tools %j as %s",
		async (own, tools, label, place) => {
			const data = makeSnapshot({ grants: direct(rules(own)) });
			const [{ id, url }] = data.connections;
			writeCatalogCache(
				data.user.email,
				id,
				url,
				{ tools, resources: [], prompts: [] },
				new Date().toISOString(),
			);
			await mount("devices", { data });
			await openConnections();
			expect(accessText(place)).toBe(label);
		},
	);

	it("shows full access that comes from a source over a named tool", async () => {
		await mount("devices", {
			data: makeSnapshot({
				grants: direct(rules({ allow: names({ tools: ["read"] }) })),
			}),
			sources: [source("Support team", { full: true })],
		});
		expect(await openConnections()).toContain("full access");
	});
});

describe("Connections page with extra sources", () => {
	it("shows the agent a source gives access to", async () => {
		await mount("connections", { sources: [support] });
		expect(text()).toContain("1 agent");
		expect(avatars()).toBe(1);
	});

	it("leaves out an agent whose grant a source blocks entirely", async () => {
		const own = rules({ allow: names({ tools: ["read"] }) });
		await mount("connections", {
			data: makeSnapshot({
				agents: [makeAgent(), makeAgent({ id: "a2", label: "Reader" })],
				grants: ["a1", "a2"].map((agentId) => ({
					agentId,
					connectionId: "c1",
					version: "v1",
					rules: own,
				})),
			}),
			sources: [source("Finance", { block: names({ tools: ["read"] }) })],
		});
		expect(text()).toContain("1 agent");
		expect(avatars()).toBe(1);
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
						version: "v1",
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
					from: { agentId: "a1", connectionId: "c1", version: "v1" },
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
					from: { agentId: "a2", connectionId: "c1", version: null },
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
			[
				{
					from: { connectionId: "c1", version: null },
					rules: rules({ requireApproval: ["read"] }),
				},
			],
		]);
	});

	it("marks full access from a source as inherited and names it", async () => {
		await mount("access", {
			sources: [source("Support team", { full: true })],
		});
		expect(text()).toContain("Inherited from Support team.");
		expect(state("read")).toBe("Allowed by Support team");
		expect(text()).toContain("“Everything” allows unset tools.");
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
		expect(described("docs://a")).toBe("Allowed by Support team");
	});

	it("names the source that blocks a resource", async () => {
		await mount("access", {
			data: makeSnapshot({
				grants: direct(rules({ allow: names({ resources: ["docs://a"] }) })),
			}),
			sources: [
				source("Finance", { block: names({ resources: ["docs://a"] }) }),
			],
			view: { server: "c1", agent: "a1", capability: "resources" },
		});
		expect(described("docs://a")).toBe("Blocked by Finance");
	});

	it("shows a prompt the server does not list when a source allows it", async () => {
		await mount("access", {
			sources: [
				source("Support team", { allow: names({ prompts: ["brief"] }) }),
			],
			view: { server: "c1", agent: "a1", capability: "prompts" },
		});
		expect(described("brief")).toBe("Allowed by Support team");
	});

	it.each([
		["blocks", { block: names({ tools: ["drop"] }) }],
		["requires approval for", { requireApproval: ["drop"] }],
		["allows", { allow: names({ tools: ["drop"] }) }],
	])(
		"offers no Allow under a source's approval when the grant %s the tool",
		async (_, own) => {
			await mount("access", {
				data: makeSnapshot({ grants: direct(rules(own)) }),
				sources: mixed,
			});
			const mode = await openMode("drop");
			expect(mode("Allow").textContent).toContain(
				"Approval required by Finance",
			);
			expect(mode("Allow").getAttribute("aria-disabled")).toBe("true");
			expect(mode("Block").getAttribute("aria-disabled")).not.toBe("true");
		},
	);

	it("lists sources with the same name once, with their rules together", async () => {
		await mount("access", { sources: [support, support, mixed[1]] });
		expect(text()).toContain("Rules from other sources· 2");
	});

	it("credits Everyone for tools its unsaved rule allows", async () => {
		const sources = [source("Finance", { block: names({ tools: ["send"] }) })];
		const { show } = await mount("access", {
			everyone: true,
			sources,
			view: { server: "c1", agent: "everyone" },
		});
		await click((await openMode("read"))("Allow"));
		await show({ server: "c1", agent: "a1" });
		expect(text()).toContain("2 set under Everyone and Finance stay as set");
	});

	it("applies a starter without lifting a source's block or saving it", async () => {
		const { saveGrant } = await mount("access", {
			sources: [source("Finance", { block: names({ tools: ["send"] }) })],
			starters: [
				{
					id: "s",
					name: "Read items",
					description: "Read.",
					allow: ["read", "send"],
				},
			],
		});
		await click(
			Array.from(document.querySelectorAll("button")).find((button) =>
				button.textContent?.startsWith("Read items"),
			)!,
		);
		expect(text()).toContain("Still blocked: send.");
		await click(findButton(document.body, "Save changes"));
		expect(saveGrant.mock.calls).toEqual([
			[
				{
					from: { agentId: "a1", connectionId: "c1", version: null },
					rules: rules({ allow: names({ tools: ["read"] }) }),
				},
			],
		]);
	});

	it("uses each agent's own sources for a device-wide change", async () => {
		const { saveGrant } = await mount("access", {
			data: makeSnapshot({
				agents: [makeAgent(), makeAgent({ id: "a2", label: "Reader" })],
			}),
			sources: [
				source("Finance", { block: names({ tools: ["send"] }) }),
				source(
					"Finance",
					{ block: names({ tools: ["read"] }) },
					{ agentId: "a2" },
				),
			],
		});
		await click(
			document.querySelector(
				'[aria-label="Change access for every agent on Laptop"]',
			)!,
		);
		await click(
			Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) =>
				item.textContent?.startsWith("Allow all tools shown"),
			)!,
		);
		await click(findButton(document.body, "Save changes"));
		expect(saveGrant.mock.calls).toEqual([
			[
				{
					from: { agentId: "a1", connectionId: "c1", version: null },
					rules: rules({ allow: names({ tools: ["read", "drop"] }) }),
				},
			],
			[
				{
					from: { agentId: "a2", connectionId: "c1", version: null },
					rules: rules({ allow: names({ tools: ["send", "drop"] }) }),
				},
			],
		]);
	});

	it("mentions no source when none is passed", async () => {
		await mount("access");
		expect(text()).toContain("Writer can’t use Tracker yet.");
		expect(text()).not.toContain("Rules from other sources");
		expect(text()).toContain("Unset tools are not allowed.");
	});
});

describe("tool menu under an Everyone approval", () => {
	const blocks = rules({ block: names({ tools: ["drop"] }) });
	const approves = rules({ requireApproval: ["drop"] });
	const allAgentGrants = [
		{ connectionId: "c1", version: "v1", rules: approves },
	];
	const disabled = (item: HTMLElement) =>
		item.getAttribute("aria-disabled") === "true";

	it.each([
		["Block", blocks, "Require approval", approves],
		["Require approval", approves, "Block", blocks],
	])(
		"offers no Allow over an agent's own %s and keeps the other modes",
		async (own, before, other, after) => {
			const { saveGrant } = await mount("access", {
				everyone: true,
				data: makeSnapshot({ grants: direct(before), allAgentGrants }),
			});
			let mode = await openMode("drop");
			expect(mode("Allow").textContent).toBe("AllowEveryone requires approval");
			expect(disabled(mode("Allow"))).toBe(true);
			expect(mode(own).getAttribute("aria-checked")).toBe("true");
			for (const label of ["Require approval", "Block", "Use default"])
				expect(disabled(mode(label))).toBe(false);

			await click(mode("Use default"));
			expect(state("drop")).toBe("Requires approval from Everyone");
			mode = await openMode("drop");
			await click(mode(other));
			await click(findButton(document.body, "Save changes"));
			expect(saveGrant.mock.calls).toEqual([
				[
					{
						from: { agentId: "a1", connectionId: "c1", version: "v1" },
						rules: after,
					},
				],
			]);
		},
	);

	it("still offers Allow in the Everyone column", async () => {
		await mount("access", {
			everyone: true,
			data: makeSnapshot({ allAgentGrants }),
			view: { server: "c1", agent: "everyone" },
		});
		const mode = await openMode("drop");
		expect(mode("Allow").textContent).toBe("AllowRuns without review");
		expect(disabled(mode("Allow"))).toBe(false);
	});

	it("still offers Allow over an own Block without an approval", async () => {
		await mount("access", {
			everyone: true,
			data: makeSnapshot({ grants: direct(blocks) }),
		});
		const mode = await openMode("drop");
		expect(mode("Allow").textContent).toBe("AllowRuns without review");
		expect(disabled(mode("Allow"))).toBe(false);
	});
});
