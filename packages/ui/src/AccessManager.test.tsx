import type { Rules, Snapshot } from "@toolstile/api/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { makeConnection, makeSnapshot } from "./test-helpers";
import {
	AccessManager,
	addNameProblem,
	applyStarter,
	type CatalogState,
	catalogProblem,
	StarterStrip,
	setToolMode,
	toolCell,
	unsavedRowNames,
} from "./AccessManager";
import { QueryProvider } from "./Query";
import { emptyRules, setFull } from "./access-rules";

const rules = (patch: Partial<Rules> = {}): Rules => ({
	...emptyRules(),
	...patch,
});
const tools = (list: string[]) => ({ ...emptyRules().allow, tools: list });

describe("per-tool modes", () => {
	it("sets exclusive modes, honors precedence, and never lifts Everyone locks", () => {
		const base = rules({
			allow: tools(["read", "send"]),
			block: { ...emptyRules().block, prompts: ["p"] },
		});
		const approval = setToolMode(base, "send", "approval");
		expect(approval.allow.tools).toEqual(["read"]);
		expect(approval.requireApproval).toEqual(["send"]);
		expect(approval.block.prompts).toEqual(["p"]);
		expect(toolCell(approval, "send")).toEqual({
			effect: "approval",
			own: "approval",
		});
		const blocked = setToolMode(approval, "send", "block");
		expect(blocked.requireApproval).toBeUndefined();
		expect(setToolMode(blocked, "send", "default")).toEqual(
			rules({ allow: tools(["read"]), block: base.block }),
		);
		expect(setFull(setFull(approval, true), false).requireApproval).toEqual([
			"send",
		]);

		const everyone = rules({
			requireApproval: ["send"],
			block: { ...emptyRules().block, tools: ["drop"] },
		});
		const fullOwn = rules({ full: true });
		expect(toolCell(fullOwn, "send", everyone)).toMatchObject({
			effect: "approval",
			everyoneLock: "approval",
		});
		expect(setToolMode(fullOwn, "send", "allow", everyone)).toBe(fullOwn);
		expect(setToolMode(fullOwn, "drop", "approval", everyone)).toBe(fullOwn);
		expect(
			toolCell(
				setToolMode(fullOwn, "send", "block", everyone),
				"send",
				everyone,
			).effect,
		).toBe("blocked");
	});
});

describe("access grid rendering", () => {
	const data = makeSnapshot({
		connections: [
			makeConnection({ label: "Mail", url: "https://mail.example.test/mcp" }),
		],
		grants: [
			{
				agentId: "a1",
				connectionId: "c1",
				version: "v1",
				rules: rules({ allow: tools(["read"]), requireApproval: ["send"] }),
			},
		],
	});
	const noAccess: Snapshot = { ...data, grants: [] };
	const ready: CatalogState = {
		status: "ready",
		data: { tools: ["read", "send", "drop"], resources: [], prompts: [] },
		checkedAt: "2026-10-23T00:00:00.000Z",
	};
	const render = ({
		catalog = ready,
		snapshot = data,
		view = { server: "c1" as string },
		everyone,
	}: {
		catalog?: CatalogState;
		snapshot?: Snapshot;
		view?: Parameters<typeof AccessManager>[0]["view"];
		everyone?: boolean;
	} = {}) =>
		renderToStaticMarkup(
			<QueryProvider>
				<AccessManager
					data={snapshot}
					api={{} as never}
					everyone={everyone ? ({} as never) : undefined}
					view={view}
					onViewChange={() => undefined}
					catalogs={{ c1: catalog }}
					loadCatalog={() => undefined}
					busy={false}
					save={async () => true}
					reload={async () => undefined}
					onDirtyChange={() => undefined}
					onSignIn={() => undefined}
					onConnectAgent={() => undefined}
					connectionAccessSummary={() => ""}
				/>
			</QueryProvider>,
		);

	it("renders cell labels, full-access checkbox, built-in tools, and hints", () => {
		const html = render({
			catalog: {
				...ready,
				data: {
					...ready.data,
					hints: [
						{ name: "read", readOnly: true },
						{ name: "drop", destructive: true },
					],
				},
			},
		});
		expect(html).toContain('aria-label="read for Writer on Laptop: Allowed"');
		expect(html).toContain(
			'aria-label="send for Writer on Laptop: Requires approval"',
		);
		expect(html).toContain(
			'aria-label="drop for Writer on Laptop: Not allowed"',
		);
		expect(html).toContain(
			'aria-label="Everything, including ones added later: allow every tool, resource and prompt on Mail for Writer on Laptop"',
		);
		expect(html).toContain("Built into Toolstile");
		expect(html.match(/Always available/g)).toHaveLength(3);
		expect(html).toContain(">Read-only</span>");
		expect(html).toContain(">Destructive</span>");
		expect(html).toMatch(/aria-expanded="false"[^>]*>.*More options/);
		expect(
			render({ view: { server: "c1", capability: "resources" } }),
		).not.toContain("Built into Toolstile");
	});

	it("explains blocks under Everything and shows plain error text on failed catalog", () => {
		expect(render()).not.toContain("stays blocked");
		expect(
			render({
				snapshot: {
					...data,
					grants: [
						{
							agentId: "a1",
							connectionId: "c1",
							version: "v1",
							rules: rules({
								full: true,
								block: { ...emptyRules().block, tools: ["drop"] },
							}),
						},
					],
				},
			}),
		).toContain("A blocked tool stays blocked, even under “Everything”.");

		const err = render({
			catalog: { status: "error", message: "Internal server error" },
		});
		expect(err).not.toContain("Internal server error");
		expect(err).toContain("Couldn’t load the list of tools from Mail.");
		expect(err).toMatch(/aria-expanded="true"[^>]*>.*More options/);
	});

	it("offers first-grant callout only when agent has no effective access", () => {
		expect(render({ snapshot: noAccess })).toContain(
			"Allow all 3 Mail tools for Writer</button>",
		);
		expect(
			render({
				catalog: { ...ready, data: { ...ready.data, tools: ["read"] } },
				snapshot: noAccess,
			}),
		).toContain("Allow the 1 Mail tool for Writer</button>");
		expect(render()).not.toContain("can’t use Mail yet");
		expect(
			render({
				snapshot: noAccess,
				view: { server: "c1", agent: "everyone" },
				everyone: true,
			}),
		).not.toContain("can’t use");
		expect(
			render({ snapshot: noAccess, view: { server: "c1", query: "re" } }),
		).not.toContain("can’t use");

		const withEveryone = (everyoneRules: Rules, own?: Rules) =>
			render({
				everyone: true,
				view: { server: "c1", agent: "a1" },
				snapshot: {
					...noAccess,
					grants: own
						? [{ agentId: "a1", connectionId: "c1", version: "v1", rules: own }]
						: [],
					allAgentGrants: [
						{ connectionId: "c1", version: "v1", rules: everyoneRules },
					],
				},
			});
		expect(withEveryone(rules({ allow: tools(["read"]) }))).not.toContain(
			"can’t use Mail yet",
		);
		expect(
			withEveryone(
				rules({ block: { tools: ["drop"], resources: [], prompts: [] } }),
			),
		).toContain("Allow all 2 Mail tools for Writer</button>");
		expect(
			withEveryone(
				rules({
					block: {
						tools: ["read", "send", "drop"],
						resources: [],
						prompts: [],
					},
				}),
			),
		).toContain("Every tool here is set under Everyone.");
	});
});

describe("row validation, catalog problems, and starters", () => {
	it.each([
		["send_mail", "tools", ""],
		["a\tb", "tools", /control character/],
		["read\u202Etool", "tools", /control character/],
		["a".repeat(201), "tools", /200 characters or fewer/],
		[`docs://${"a".repeat(250)}`, "resources", /256 characters or fewer/],
	] as const)("validates added row %s (%s)", (name, kind, expected) => {
		if (typeof expected === "string")
			expect(addNameProblem(name, kind)).toBe(expected);
		else expect(addNameProblem(name, kind)).toMatch(expected);
	});

	it("tracks unsaved rows and formats catalog problems", () => {
		expect(
			unsavedRowNames(
				["typed", "kept", "offered"],
				"tools",
				[rules()],
				["offered"],
			),
		).toEqual(["typed", "kept"]);
		expect(
			unsavedRowNames(["typed"], "tools", [
				rules({ requireApproval: ["typed"] }),
			]),
		).toEqual([]);
		expect(catalogProblem("Sign in to Linear again")).toBe(
			"Sign in to Linear again.",
		);
		expect(catalogProblem("Internal server error")).toBe(
			"The server did not answer the request for its list.",
		);
	});

	it("applies starters without lifting blocks/approvals and renders StarterStrip", () => {
		const starter = {
			id: "read",
			name: "Read items",
			description: "Find and read items.",
			allow: ["find", "read", "gone"],
			requireApproval: ["save"],
		};
		const offered = ["find", "read", "save", "drop", "other"];
		const own = rules({
			allow: tools(["other"]),
			block: { ...emptyRules().block, tools: ["find"] },
			requireApproval: ["read"],
		});
		const everyone = rules({
			block: { ...emptyRules().block, tools: ["save"] },
		});
		const applied = applyStarter(own, starter, offered, everyone)!;
		expect(applied.blocked).toEqual(["save", "find"]);
		expect(applied.approval).toEqual(["read"]);
		expect(applied.missing).toEqual(["gone"]);
		expect(applied.rules.full).toBe(false);
		expect(applyStarter(rules({ full: true }), starter, offered)).toBeNull();

		const html = renderToStaticMarkup(
			<StarterStrip
				starters={[starter]}
				applied={{ ...applied, name: "Read items" }}
				who="Writer on Laptop"
				full={false}
				busy={false}
				onApply={() => undefined}
			/>,
		);
		expect(html).toContain("Suggested starting access");
		expect(html).toContain("3 allowed · 1 requires approval");
		expect(html).toContain("Nothing is saved until you choose Save changes.");
		expect(html).toMatch(/Still blocked: .*<code[^>]*>find<\/code>/);
	});
});
