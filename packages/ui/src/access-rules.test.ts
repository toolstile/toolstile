import type { Rules, Snapshot } from "@toolstile/api/contract";
import { describe, expect, it } from "vitest";
import { makeAgent, makeSnapshot } from "./test-helpers";
import {
	accessSummary,
	capabilityRows,
	cellState,
	connectionAccess,
	connectionAccessLabel,
	countChanges,
	emptyRules,
	isEmptyRules,
	setApproval,
	setFull,
	toggleCell,
	toggleCells,
} from "./access-rules";

const rules = (
	patch: {
		full?: boolean;
		allow?: Partial<Rules["allow"]>;
		block?: Partial<Rules["block"]>;
		requireApproval?: string[];
	} = {},
): Rules => ({
	full: patch.full ?? false,
	allow: { ...emptyRules().allow, ...patch.allow },
	block: { ...emptyRules().block, ...patch.block },
	...(patch.requireApproval ? { requireApproval: patch.requireApproval } : {}),
});

describe("access grid cells & Everyone interplay", () => {
	it("toggles direct allows, full-access blocks, URI templates, and stays immutable", () => {
		const own = rules({ allow: { tools: ["a"] } });
		const snap = structuredClone(own);
		const checked = toggleCell(emptyRules(), "tools", "create_issue", true);
		expect(cellState(checked, "tools", "create_issue")).toEqual({
			checked: true,
		});
		expect(toggleCell(checked, "tools", "create_issue", false)).toEqual(
			emptyRules(),
		);

		const full = setFull(emptyRules(), true);
		expect(cellState(full, "tools", "delete_repo")).toEqual({
			checked: true,
			inherited: "all",
		});
		const blocked = toggleCell(full, "tools", "delete_repo", false);
		expect(cellState(blocked, "tools", "delete_repo")).toEqual({
			checked: false,
			blocked: "self",
		});
		expect(toggleCell(blocked, "tools", "delete_repo", true)).toEqual(full);
		expect(
			toggleCell(rules({ block: { tools: ["push"] } }), "tools", "push", true),
		).toEqual(rules({ allow: { tools: ["push"] } }));

		const tpl = "docs://project/{path}{?revision}";
		const withTpl = toggleCell(
			rules({ allow: { resources: [tpl] } }),
			"resources",
			"file:///r",
			true,
		);
		expect(
			toggleCell(withTpl, "resources", tpl, false).allow.resources,
		).toEqual(["file:///r"]);
		toggleCell(own, "tools", "b", true);
		expect(own).toEqual(snap);
	});

	it("handles Everyone inheritance, agent blocks, and unliftable Everyone blocks", () => {
		const everyone = rules({
			allow: { tools: ["search"] },
			block: { tools: ["drop"] },
		});
		expect(cellState(emptyRules(), "tools", "search", everyone)).toEqual({
			checked: true,
			inherited: "everyone",
		});
		expect(
			cellState(emptyRules(), "tools", "x", rules({ full: true })),
		).toEqual({
			checked: true,
			inherited: "everyone-all",
		});
		const agentBlock = toggleCell(
			emptyRules(),
			"tools",
			"search",
			false,
			everyone,
		);
		expect(agentBlock).toEqual(rules({ block: { tools: ["search"] } }));
		expect(toggleCell(agentBlock, "tools", "search", true, everyone)).toEqual(
			emptyRules(),
		);
		const own = rules({ allow: { tools: ["drop"] } });
		expect(cellState(own, "tools", "drop", everyone)).toEqual({
			checked: false,
			blocked: "everyone",
		});
		expect(toggleCell(own, "tools", "drop", true, everyone)).toBe(own);
	});

	it("applies bulk toggles, counts changes, builds rows, and summarises access", () => {
		const all = toggleCells(emptyRules(), "tools", ["a", "b", "c"], true);
		expect(countChanges(emptyRules(), all)).toBe(3);
		expect(toggleCells(all, "tools", ["a", "b"], false)).toEqual(
			rules({ allow: { tools: ["c"] } }),
		);
		expect(isEmptyRules(emptyRules())).toBe(true);
		expect(isEmptyRules(all)).toBe(false);

		expect(
			capabilityRows(
				"tools",
				{ names: ["a", "b"], descriptions: new Map([["a", "Reads"]]) },
				[rules({ allow: { tools: ["gone", "a"] }, block: { tools: ["old"] } })],
				["typed", "b"],
			),
		).toEqual([
			{ name: "a", description: "Reads", offered: true },
			{ name: "b", description: undefined, offered: true },
			{ name: "gone", offered: false },
			{ name: "old", offered: false },
			{ name: "typed", offered: false },
		]);

		expect(accessSummary([emptyRules()])).toBeNull();
		expect(
			accessSummary([rules({ full: true, block: { tools: ["x", "y"] } })]),
		).toBe("full access, 2 blocked");
		expect(
			accessSummary([
				rules({ allow: { tools: ["a", "b", "c"], prompts: ["p"] } }),
				rules({ allow: { tools: ["a"] }, block: { tools: ["c"] } }),
			]),
		).toBe("2 tools, 1 prompt");
	});
});

describe("connection access counts & approval-required tools", () => {
	const now = Date.parse("2026-10-23T00:00:00.000Z");

	it("counts only active agents with effective access and separates all-agent rules", () => {
		const data: Snapshot = makeSnapshot({
			connections: [],
			devices: [
				{ id: "d1", label: "Laptop", revoked: false },
				{ id: "d2", label: "Old", revoked: true },
			],
			agents: [
				makeAgent({ id: "full" }),
				makeAgent({ id: "listed" }),
				makeAgent({ id: "self-blocked" }),
				makeAgent({ id: "none" }),
				makeAgent({ id: "expired", expiresAt: "2020-01-01T00:00:00.000Z" }),
				makeAgent({ id: "revoked", revoked: true }),
				makeAgent({ id: "revoked-device", deviceId: "d2" }),
			],
			grants: [
				{
					agentId: "full",
					connectionId: "c",
					version: "v1",
					rules: rules({ full: true, block: { tools: ["delete"] } }),
				},
				{
					agentId: "listed",
					connectionId: "c",
					version: "v1",
					rules: rules({ allow: { tools: ["read"] } }),
				},
				{
					agentId: "self-blocked",
					connectionId: "c",
					version: "v1",
					rules: rules({
						allow: { tools: ["read"] },
						block: { tools: ["read"] },
					}),
				},
				...["expired", "revoked", "revoked-device"].map((agentId) => ({
					agentId,
					connectionId: "c",
					version: "v1",
					rules: rules({ full: true }),
				})),
			],
		});
		const access = connectionAccess(data, "c", now);
		expect(access).toEqual({ agents: 2, active: 4, allAgentRule: false });
		expect(connectionAccessLabel(access)).toBe("2 agents have access");
		expect(connectionAccessLabel(access, true)).toBe("2 agents");
		expect(connectionAccessLabel(connectionAccess(data, "other", now))).toBe(
			"No agent access",
		);

		const allAgentData = makeSnapshot({
			connections: [],
			agents: [
				makeAgent({ id: "a" }),
				makeAgent({ id: "b" }),
				makeAgent({ id: "c" }),
			],
			grants: [
				{
					agentId: "a",
					connectionId: "c",
					version: "v1",
					rules: rules({ block: { tools: ["read"] } }),
				},
			],
			allAgentGrants: [
				{
					connectionId: "c",
					version: "v1",
					rules: rules({ allow: { tools: ["read"] } }),
				},
			],
		});
		const allAccess = connectionAccess(allAgentData, "c", now);
		expect(allAccess).toEqual({ agents: 2, active: 3, allAgentRule: true });
		expect(connectionAccessLabel(allAccess)).toBe(
			"2 agents have access · All-agent rule",
		);
	});

	it("handles approval-required tools through cellState, setApproval, toggles, and summaries", () => {
		const gated = rules({
			allow: { tools: ["search"] },
			requireApproval: ["create"],
		});
		expect(cellState(gated, "tools", "create")).toEqual({
			checked: true,
			approval: "self",
		});
		expect(
			cellState(
				rules({ allow: { tools: ["create"] } }),
				"tools",
				"create",
				rules({ requireApproval: ["create"] }),
			),
		).toEqual({ checked: true, approval: "everyone" });
		expect(
			cellState(
				{ ...gated, block: { ...gated.block, tools: ["create"] } },
				"tools",
				"create",
			),
		).toEqual({
			checked: false,
			blocked: "self",
		});
		const immediate = setApproval(gated, "create", false);
		expect(immediate.allow.tools).toEqual(["search", "create"]);
		expect(immediate).not.toHaveProperty("requireApproval");
		expect(
			setApproval(
				immediate,
				"create",
				false,
				rules({ requireApproval: ["create"] }),
			),
		).toBe(immediate);
		expect(accessSummary([gated])).toBe("1 tool, 1 needs approval");
		expect(
			capabilityRows("tools", undefined, [gated]).map((r) => r.name),
		).toEqual(["search", "create"]);
	});
});
