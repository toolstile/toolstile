import type { Rules, Snapshot } from "@toolstile/api/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
	makeAgent,
	makeConnection,
	makeSetupState,
	makeSnapshot,
} from "./test-helpers";
import { type AccessSource, emptyRules } from "./access-rules";
import { automaticSelection, SetupGuide, toolSummary } from "./SetupGuide";
import type { SetupApi, SetupState } from "./setup-contract";

const connection = makeConnection({
	label: "deepwiki.com",
	status: "connected",
	authentication: "none" as never,
	url: "https://mcp.deepwiki.com/mcp",
});
const snapshot = (patch: Partial<Snapshot> = {}) =>
	makeSnapshot({
		connections: [connection],
		agents: [],
		devices: [],
		...patch,
	});
const state = (patch: Partial<SetupState> = {}) =>
	makeSetupState({
		connectionId: "c1",
		completed: {
			connect: true,
			agent: false,
			access: false,
			verify: false,
			call: false,
		},
		...patch,
	});
const api = (): SetupApi => ({
	setupStatus: vi.fn(),
	setupAgents: vi.fn(async () => ({ agentIds: [] })),
	saveSetup: vi.fn(),
	verifySetup: vi.fn(),
	setupFirstCall: vi.fn(async () => ({ firstCall: null })),
});
const render = (
	setup: SetupState,
	data: Snapshot,
	props: {
		accessSources?: readonly AccessSource[];
		onViewCall?(id: string): void;
		firstCallNote?: string;
		variant?: "inline" | "docked";
	} = {},
) =>
	renderToStaticMarkup(
		<SetupGuide
			state={setup}
			api={api()}
			data={data}
			endpoint="https://toolstile.example/mcp"
			onState={() => undefined}
			onDialog={() => undefined}
			onConfigureAccess={() => undefined}
			onDone={() => undefined}
			{...props}
		/>,
	);

const granted = () =>
	snapshot({
		agents: [makeAgent({ id: "a", label: "Claude Code" })],
		grants: [
			{
				agentId: "a",
				connectionId: "c1",
				version: "v1",
				rules: {
					...emptyRules(),
					allow: { ...emptyRules().allow, tools: ["ask_wiki_question"] },
				},
			},
		],
	});
const verified = (patch: Partial<SetupState> = {}) =>
	state({
		step: "verify",
		agentId: "a",
		completed: {
			connect: true,
			agent: true,
			access: true,
			verify: true,
			call: false,
		},
		verifiedAt: "2026-10-28T00:00:00.000Z",
		...patch,
	});
const called = verified({
	completed: {
		connect: true,
		agent: true,
		access: true,
		verify: true,
		call: true,
	},
	firstCall: {
		id: "act-1",
		target: "ask_wiki_question",
		createdAt: "2026-10-28T00:01:00.000Z",
		failed: false,
	},
});

describe("automatic setup selections", () => {
	const reachable = { id: "c1", status: "reachable" };
	const junk = { id: "junk", status: "needs attention" };
	const a = { id: "a", status: "reachable" };
	const b = { id: "b", status: "reachable" };

	it.each([
		[
			"token created in step 2",
			{
				step: "agent" as const,
				connections: [connection],
				agentIds: ["old", "new"],
				connectionId: "c1",
				agentId: "old",
				knownAgentIds: new Set(["old"]),
				tokenBaseline: new Set(["old"]),
			},
			{ setupAgentId: "new", setupStep: "access" },
		],
		[
			"token dialog waiting",
			{
				step: "agent" as const,
				connections: [connection],
				agentIds: ["a", "b"],
				knownAgentIds: new Set(["a", "b"]),
				tokenBaseline: new Set(["a", "b"]),
			},
			undefined,
		],
		[
			"new agent signed in",
			{
				step: "agent" as const,
				connections: [connection],
				agentIds: ["a", "b", "signed-in"],
				agentId: "a",
				knownAgentIds: new Set(["a", "b"]),
			},
			{ setupAgentId: "signed-in", setupStep: "access" },
		],
		[
			"existing single agent",
			{
				step: "agent" as const,
				connections: [connection],
				agentIds: ["a"],
				knownAgentIds: new Set(["a"]),
			},
			{ setupAgentId: "a" },
		],
		[
			"missing selection in access",
			{ step: "access" as const, connections: [connection], agentIds: ["a"] },
			{ setupConnectionId: "c1", setupAgentId: "a" },
		],
		[
			"step 1 ready advances",
			{
				step: "connect" as const,
				connections: [reachable],
				agentIds: [],
				connectionId: "c1",
				connectReady: true,
			},
			{ setupStep: "agent" },
		],
		[
			"step 1 stayOnConnect holds",
			{
				step: "connect" as const,
				connections: [reachable],
				agentIds: [],
				connectionId: "c1",
				connectReady: true,
				stayOnConnect: true,
			},
			undefined,
		],
		[
			"step 1 auth required holds",
			{
				step: "connect" as const,
				connections: [{ id: "c1", status: "authentication required" }],
				agentIds: [],
				connectionId: "c1",
				connectReady: true,
			},
			undefined,
		],
		[
			"step 1 authenticated advances",
			{
				step: "connect" as const,
				connections: [{ id: "c1", status: "authenticated" }],
				agentIds: [],
				connectionId: "c1",
				connectReady: true,
			},
			{ setupStep: "agent" },
		],
		[
			"single unreachable selected",
			{
				step: "connect" as const,
				connections: [junk],
				agentIds: [],
				knownConnectionIds: new Set<string>(),
			},
			{ setupConnectionId: "junk" },
		],
		[
			"reachable replaces unreachable",
			{
				step: "connect" as const,
				connections: [junk, a],
				agentIds: [],
				connectionId: "junk",
				knownConnectionIds: new Set<string>(),
			},
			{ setupConnectionId: "a" },
		],
		[
			"newest added reachable wins",
			{
				step: "connect" as const,
				connections: [junk, a, b],
				agentIds: [],
				connectionId: "junk",
				knownConnectionIds: new Set(["junk"]),
			},
			{ setupConnectionId: "b" },
		],
		[
			"several known reachable wait",
			{
				step: "connect" as const,
				connections: [junk, a, b],
				agentIds: [],
				connectionId: "junk",
				knownConnectionIds: new Set(["junk", "a", "b"]),
			},
			undefined,
		],
		[
			"never auto-finishes verify",
			{
				step: "verify" as const,
				connections: [connection],
				agentIds: ["a"],
				connectionId: "c1",
				agentId: "a",
			},
			undefined,
		],
	])("%s", (_name, input, expected) => {
		expect(automaticSelection(input)).toEqual(expected);
	});
});

describe("guided setup card", () => {
	it("renders step 1 unreachable warning and step 2 agent instructions with disabled Continue", () => {
		const step1 = render(
			state(),
			snapshot({ connections: [{ ...connection, status: "needs attention" }] }),
		);
		expect(step1).toContain("Toolstile could not reach an MCP server");
		expect(step1).toMatch(
			/disabled="" aria-describedby="[^"]+-waiting">Continue/,
		);

		const step2 = render(state({ step: "agent" }), snapshot());
		expect(step2).toContain("Create an agent token");
		expect(step2).toContain("claude mcp add --transport http toolstile");
		expect(step2).toMatch(
			/disabled="" aria-describedby="[^"]+-waiting">Continue/,
		);
	});

	it("renders step 4 waiting, fallback to step 3 when unverified, and completed/failed states", () => {
		const waitingHtml = render(verified(), granted(), {
			firstCallNote: "Host note.",
		});
		expect(waitingHtml).toContain("Step 4 of 4 · Make your first call");
		expect(waitingHtml).toContain(
			"Claude Code can use 1 tool (ask_wiki_question) on deepwiki.com.",
		);
		expect(waitingHtml).toContain("Host note.");
		expect(waitingHtml).toContain("Skip setup for now");
		expect(waitingHtml).not.toContain(">Back<");

		const fallback = render(
			verified({
				completed: {
					connect: true,
					agent: true,
					access: true,
					verify: false,
					call: false,
				},
			}),
			granted(),
		);
		expect(fallback).toContain("Step 3 of 4 · Give access");
		expect(fallback).toContain(">Back<");

		const doneHtml = render(called, granted(), { onViewCall: () => undefined });
		expect(doneHtml).toContain("Setup complete");
		expect(doneHtml).toContain("First call received.");
		expect(doneHtml).toContain("View in Activity");
		expect(doneHtml).not.toContain("Skip setup for now");

		const failedHtml = render(
			{ ...called, firstCall: { ...called.firstCall!, failed: true } },
			granted(),
		);
		expect(failedHtml).toContain(
			"The call failed. View the request in Activity.",
		);

		const namelessHtml = render(
			{ ...called, firstCall: { ...called.firstCall!, target: null } },
			granted(),
		);
		expect(namelessHtml).toContain(
			"Claude Code called a tool on deepwiki.com at ",
		);
	});

	it("renders docked card states for waiting, received, failed, and nameless calls", () => {
		const dockLine = (card: string) =>
			card.match(/role="status" title="([^"]*)"/)?.[1];
		const waitingCard = render(verified(), granted(), { variant: "docked" });
		expect(waitingCard).toContain("4 of 4");
		expect(waitingCard).toContain(">Show prompt<");
		expect(waitingCard).toContain("Skip setup for now");

		const doneCard = render(called, granted(), {
			variant: "docked",
			onViewCall: () => undefined,
		});
		expect(dockLine(doneCard)).toBe("First call received: ask_wiki_question");
		expect(doneCard).toContain(">View call<");
		expect(doneCard).not.toContain("Skip setup for now");

		expect(
			dockLine(
				render(
					{ ...called, firstCall: { ...called.firstCall!, failed: true } },
					granted(),
					{ variant: "docked" },
				),
			),
		).toBe("First call failed: ask_wiki_question");
		expect(
			dockLine(
				render(
					{ ...called, firstCall: { ...called.firstCall!, target: null } },
					granted(),
					{ variant: "docked" },
				),
			),
		).toBe("First call received");
	});
});

describe("guided setup access from host sources", () => {
	const tools = (...names: string[]) => ({
		...emptyRules().allow,
		tools: names,
	});
	const source = (
		rules: Partial<Rules>,
		target: Partial<AccessSource> = {},
	): AccessSource => ({
		agentId: "a",
		connectionId: "c1",
		name: "Support team",
		rules: { ...emptyRules(), ...rules },
		...target,
	});
	const ungranted = () => ({ ...granted(), grants: [] });
	const everyone = () => ({
		...granted(),
		allAgentGrants: [
			{
				connectionId: "c1",
				version: "v1",
				rules: { ...emptyRules(), allow: tools("list") },
			},
		],
	});

	it.each<[string, Snapshot, AccessSource[] | undefined, string]>([
		[
			"a source alone",
			ungranted(),
			[source({ allow: tools("read"), requireApproval: ["send"] })],
			"2 tools (read, send)",
		],
		[
			"a grant plus a source",
			granted(),
			[source({ allow: tools("read") })],
			"2 tools (ask_wiki_question, read)",
		],
		[
			"a source that blocks a granted tool",
			granted(),
			[
				source({
					allow: tools("read"),
					block: tools("ask_wiki_question"),
				}),
			],
			"1 tool (read)",
		],
		[
			"a grant, Everyone and a source",
			everyone(),
			[source({ allow: tools("read") })],
			"3 tools (ask_wiki_question, list, read)",
		],
		[
			"sources for another agent or connection",
			granted(),
			[
				source({ allow: tools("read") }, { agentId: "b" }),
				source({ allow: tools("read") }, { connectionId: "c2" }),
			],
			"1 tool (ask_wiki_question)",
		],
		["no sources", everyone(), undefined, "2 tools (ask_wiki_question, list)"],
	])("counts the tools from %s", (_name, data, accessSources, expected) => {
		expect(render(verified(), data, { accessSources })).toContain(
			`Claude Code can use ${expected} on deepwiki.com.`,
		);
	});
});

describe("permitted tool summary", () => {
	it.each([
		[
			{ ...emptyRules(), allow: { ...emptyRules().allow, tools: ["a", "b"] } },
			"2 tools (a, b)",
		],
		[
			{
				...emptyRules(),
				allow: { ...emptyRules().allow, tools: ["a", "b", "c", "d"] },
			},
			"4 tools",
		],
		[{ ...emptyRules(), full: true }, "all tools"],
		[{ ...emptyRules(), requireApproval: ["send"] }, "1 tool (send)"],
	])("summarizes %j as %s", (rule, expected) => {
		expect(toolSummary([rule])).toBe(expected);
	});
});
