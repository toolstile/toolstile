// @vitest-environment happy-dom
import type { AccessSearch, Rules, Snapshot } from "@toolstile/api/contract";
import { act, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	click,
	findButton,
	flush,
	hasButton,
	makeAgent,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
} from "./test-helpers";
import { AccessManager, type CatalogState } from "./AccessManager";
import { emptyRules } from "./access-rules";

setupDomCleanup();

const catalog: CatalogState = {
	status: "ready",
	data: { tools: ["read", "send", "drop"], resources: [], prompts: [] },
	checkedAt: "2026-10-30T00:00:00.000Z",
};
const allow = (...tools: string[]): Rules => ({
	...emptyRules(),
	allow: { ...emptyRules().allow, tools },
});
const block = (rules: Rules, ...tools: string[]): Rules => ({
	...rules,
	allow: {
		...rules.allow,
		tools: rules.allow.tools.filter((name) => !tools.includes(name)),
	},
	block: { ...rules.block, tools },
});

type Save = {
	from: { agentId?: string; connectionId: string; version: string | null };
	rules?: Rules;
};
const everyoneId = "everyone";

/** The page over a server that refuses a save whose version is not the stored one. */
async function mount(initial: Record<string, Rules>, view: AccessSearch) {
	const stored = new Map<string, { rules: Rules; version: string }>();
	let revision = 0;
	const store = (id: string, rules: Rules) =>
		stored.set(id, { rules, version: `v${++revision}` });
	for (const [id, rules] of Object.entries(initial)) store(id, rules);
	const load = (): Snapshot =>
		makeSnapshot({
			agents: [makeAgent(), makeAgent({ id: "a2", label: "Reader" })],
			grants: [...stored].flatMap(([agentId, grant]) =>
				agentId === everyoneId
					? []
					: [{ agentId, connectionId: "c1", ...grant }],
			),
			allAgentGrants: [...stored].flatMap(([id, grant]) =>
				id === everyoneId ? [{ connectionId: "c1", ...grant }] : [],
			),
		});
	const write = vi.fn(async (input: Save) => {
		const id = input.from.agentId ?? everyoneId;
		if ((stored.get(id)?.version ?? null) !== input.from.version)
			throw new Error("conflict");
		if (input.rules) store(id, input.rules);
		else stored.delete(id);
		return { ok: true };
	});
	let refresh = async () => {};
	const dirty = vi.fn();
	function Page() {
		const [data, setData] = useState(load);
		const [error, setError] = useState("");
		refresh = async () => setData(load());
		return (
			<>
				<p>{error}</p>
				<AccessManager
					data={data}
					api={{ saveGrant: write } as never}
					everyone={
						{ saveAllAgentGrant: write, removeAllAgentGrant: write } as never
					}
					view={view}
					onViewChange={() => undefined}
					catalogs={{ c1: catalog }}
					loadCatalog={() => undefined}
					busy={false}
					save={async (work) => {
						try {
							await work();
							await refresh();
							return true;
						} catch (failure) {
							setError(String(failure));
							return false;
						}
					}}
					reload={() => refresh()}
					onDirtyChange={dirty}
					onSignIn={() => undefined}
					onConnectAgent={() => undefined}
					connectionAccessSummary={() => ""}
				/>
			</>
		);
	}
	await renderDom(<Page />);
	return {
		stored,
		store,
		write,
		dirty,
		refresh: () => act(() => refresh()),
	};
}

const text = () => document.body.textContent ?? "";
const changedText = "This access changed after you started editing.";
const state = (tool: string, who = "Writer on Laptop") =>
	document
		.querySelector(`[aria-label^="${tool} for ${who}:"]`)
		?.getAttribute("aria-label")
		?.split(": ")[1];
async function choose(tool: string, mode: string, who = "Writer on Laptop") {
	const trigger = document.querySelector(`[aria-label^="${tool} for ${who}:"]`);
	if (!trigger) throw new Error(`No mode menu for ${tool}`);
	await click(trigger);
	const item = Array.from(
		document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
	).find((element) => element.textContent?.startsWith(mode));
	if (!item) throw new Error(`No mode "${mode}"`);
	await click(item);
}
const save = async () => {
	await click(findButton(document.body, "Save changes"));
	await flush();
};
const one = { server: "c1", agent: "a1" };

describe("access that changed while it was edited", () => {
	it("keeps a newer block and offers the edit back without applying it", async () => {
		const before = allow("read", "drop");
		const page = await mount({ a1: before }, one);
		await choose("send", "Allow");
		// Another tab blocks a tool this page still shows as allowed.
		page.store("a1", block(before, "drop"));
		await save();

		expect(page.write).toHaveBeenCalledTimes(1);
		expect(page.stored.get("a1")?.rules).toEqual(block(before, "drop"));
		expect(text()).toContain(changedText);
		expect(text()).toContain(
			"Writer on Laptop · send: you chose Allowed, now Not set",
		);
		expect(state("drop")).toBe("Blocked");
		expect(state("send")).toBe("Not allowed");
		expect(hasButton(document.body, "Save changes")).toBe(false);
		expect(page.dirty).toHaveBeenLastCalledWith(true);

		await click(findButton(document.body, "Restore my edits"));
		expect(text()).not.toContain(changedText);
		expect(state("send")).toBe("Allowed");
		expect(state("drop")).toBe("Blocked");
		expect(page.write).toHaveBeenCalledTimes(1);
		await save();
		expect(page.stored.get("a1")?.rules).toEqual(
			block(allow("read", "send"), "drop"),
		);
		expect(page.dirty).toHaveBeenLastCalledWith(false);
	});

	it("sets the edit aside as soon as newer access loads, and can discard it", async () => {
		const page = await mount({ a1: allow("read") }, one);
		await choose("read", "Block");
		page.store("a1", allow("read", "send"));
		await page.refresh();
		expect(text()).toContain("read: you chose Blocked, now Allowed");
		expect(state("read")).toBe("Allowed");
		expect(page.write).not.toHaveBeenCalled();

		// A second edit over the newer access joins the first when that changes too.
		await choose("drop", "Allow");
		page.store("a1", allow("send"));
		await page.refresh();
		expect(text()).toContain("read: you chose Blocked, now Not set");
		expect(text()).toContain("drop: you chose Allowed, now Not set");
		await click(findButton(document.body, "Discard my edits"));
		expect(text()).not.toContain(changedText);
		expect(page.dirty).toHaveBeenLastCalledWith(false);
	});

	it("keeps every edit set aside through repeated changes", async () => {
		const page = await mount({ a1: allow("read", "drop") }, one);
		await choose("read", "Block");
		await choose("drop", "Block");
		// Someone else makes one of the two changes, then takes it back.
		page.store("a1", block(allow("read"), "drop"));
		await page.refresh();
		await choose("send", "Allow");
		page.store("a1", allow("read", "drop"));
		await page.refresh();
		expect(text()).toContain("drop: you chose Blocked, now Allowed");
		await click(findButton(document.body, "Restore my edits"));
		expect(["read", "drop", "send"].map((tool) => state(tool))).toEqual([
			"Blocked",
			"Blocked",
			"Allowed",
		]);
	});

	it("lets a later edit of the same tool replace the one set aside", async () => {
		const page = await mount({ a1: allow("read") }, one);
		await choose("read", "Block");
		page.store("a1", allow("read", "send"));
		await page.refresh();
		await choose("read", "Require approval");
		page.store("a1", allow("read", "drop"));
		await page.refresh();
		expect(text()).toContain("read: you chose Requires approval, now Allowed");
		await click(findButton(document.body, "Restore my edits"));
		expect(state("read")).toBe("Requires approval");
	});

	it.each([
		["one agent", one],
		["a bulk edit", { server: "c1", agent: "all", query: "send" }],
	])(
		"moves focus to the notice when it replaces the save bar: %s",
		async (_, view) => {
			const page = await mount({ a1: allow("read"), a2: allow("read") }, view);
			if (view === one) await choose("send", "Allow");
			else
				await click(
					document.querySelector('[aria-label^="Allow matching tools"]')!,
				);
			page.store("a1", allow("read", "drop"));
			page.store("a2", allow("read", "drop"));
			findButton(document.body, "Save changes").focus();
			await save();
			expect(document.activeElement?.textContent).toContain(changedText);
		},
	);

	it("leaves focus alone when newer access loads while the person is elsewhere", async () => {
		const page = await mount({ a1: allow("read") }, one);
		await choose("send", "Allow");
		const filter = document.querySelector<HTMLInputElement>(
			'input[type="search"]',
		);
		filter?.focus();
		page.store("a1", allow("read", "drop"));
		await page.refresh();
		expect(text()).toContain(changedText);
		expect(document.activeElement).toBe(filter);
	});

	it("refuses a first save when access was created meanwhile", async () => {
		const page = await mount({}, one);
		await choose("read", "Allow");
		page.store("a1", block(emptyRules(), "drop"));
		await save();
		expect(page.write.mock.calls[0][0]).toMatchObject({
			from: { version: null },
		});
		expect(page.stored.get("a1")?.rules).toEqual(block(emptyRules(), "drop"));
		expect(text()).toContain("read: you chose Allowed, now Not set");
	});

	it("keeps an edit when a refresh brings the same access", async () => {
		const page = await mount({ a1: allow("read", "drop") }, one);
		await choose("send", "Allow");
		page.store("a1", allow("drop", "read"));
		await page.refresh();
		expect(text()).not.toContain(changedText);
		expect(state("send")).toBe("Allowed");
		await save();
		expect(page.stored.get("a1")?.rules.allow.tools).toContain("send");
	});

	it("removes the Everyone rule only while it is the one shown", async () => {
		const page = await mount(
			{ [everyoneId]: allow("read") },
			{ server: "c1", agent: "everyone" },
		);
		await choose("read", "Use default", "every agent");
		page.store(everyoneId, block(emptyRules(), "drop"));
		await save();
		expect(page.write.mock.calls[0][0]).toEqual({
			from: { connectionId: "c1", version: "v1" },
		});
		expect(page.stored.get(everyoneId)?.rules.block.tools).toEqual(["drop"]);
	});

	it("sets aside only the changed grant of a bulk edit", async () => {
		const page = await mount(
			{ a1: allow("read"), a2: allow("read") },
			{ server: "c1", agent: "all", query: "send" },
		);
		const allowMatching = document.querySelector(
			'[aria-label^="Allow matching tools"]',
		);
		if (!allowMatching) throw new Error("No bulk action");
		await click(allowMatching);
		page.store("a2", block(allow("read"), "drop"));
		await save();
		expect(page.stored.get("a1")?.rules).toEqual(allow("read", "send"));
		expect(page.stored.get("a2")?.rules).toEqual(block(allow("read"), "drop"));
		expect(text()).toContain(
			"Reader on Tracker · send: you chose Allowed, now Not set",
		);
		expect(text()).not.toContain("Writer on Tracker · ");

		await click(findButton(document.body, "Restore my edits"));
		expect(text()).toContain("1 grant not saved");
		await save();
		expect(page.stored.get("a2")?.rules).toEqual(
			block(allow("read", "send"), "drop"),
		);
	});
});
