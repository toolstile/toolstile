// @vitest-environment happy-dom
import type { ManagementClient } from "@toolstile/api/client";
import type { Snapshot } from "@toolstile/api/contract";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	click,
	findButton,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
} from "./test-helpers";
import { ActivityPanel, type ActivityView } from "./ActivityPanel";

setupDomCleanup();

type Entry = Snapshot["activity"][number];
const entry = (
	id: string,
	minutesAgo: number,
	patch: Partial<Entry> = {},
): Entry => ({
	id,
	agent: "Claude Code",
	connection: "deepwiki.com",
	origin: "agent",
	method: "tools/call",
	target: `tool_${id}`,
	outcome: "forwarded",
	durationMs: 120,
	createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
	...patch,
});
const dashboard = (id: string, minutesAgo: number) =>
	entry(id, minutesAgo, {
		agent: "Dashboard",
		origin: "dashboard",
		method: "tools/list",
		target: null,
	});
const note = "The linked request is no longer available.";

async function mount(
	activity: Entry[],
	view: ActivityView,
	activityRequest: ManagementClient["activityRequest"],
	pending = false,
) {
	const initialApi = { activityRequest } as unknown as ManagementClient;
	const node = (
		nextView: ActivityView,
		nextApi = initialApi,
		nextPending = pending,
	) => (
		<ActivityPanel
			data={makeSnapshot({
				connections: [],
				devices: [],
				agents: [],
				activity,
			})}
			api={nextApi}
			pending={nextPending}
			view={nextView}
			onViewChange={() => undefined}
			onNavigate={() => undefined}
		/>
	);
	const { container, rerender } = await renderDom(node(view));
	return {
		container,
		current: () =>
			container.querySelector('tr[aria-current="true"]')?.textContent ?? null,
		rerender: (
			nextView: ActivityView,
			nextReq?: ManagementClient["activityRequest"],
			nextPending = pending,
		) =>
			rerender(
				node(
					nextView,
					nextReq
						? ({ activityRequest: nextReq } as unknown as ManagementClient)
						: initialApi,
					nextPending,
				),
			),
	};
}

describe("activity panel linked request lookup", () => {
	it("loads an older linked request once, marks it, and skips already-loaded ones", async () => {
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		const lookup = vi.fn(async () => entry("old", 600));
		const { container, current, rerender } = await mount(
			[entry("a1", 1), entry("a2", 2)],
			{ request: "old" },
			lookup,
		);
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(current()).toContain("tool_old");
		expect(scroll).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("Showing all 3 recent requests");
		await rerender({ request: "old" });
		expect(lookup).toHaveBeenCalledTimes(1);

		const loadedLookup = vi.fn(async () => null);
		const m2 = await mount([entry("a1", 1)], {}, loadedLookup);
		await m2.rerender({ request: "a1" });
		expect(loadedLookup).not.toHaveBeenCalled();
		expect(m2.current()).toContain("tool_a1");
	});

	it("shows fetched dashboard request under All, missing notice, and retries failures", async () => {
		const m1 = await mount(
			[entry("a1", 1)],
			{ request: "check" },
			vi.fn(async () => dashboard("check", 600)),
		);
		expect(m1.current()).toContain("Dashboard");
		expect(
			m1.container.querySelector(
				'nav[aria-label="Source"] [aria-current="page"]',
			)?.textContent,
		).toMatch(/^All/);

		const m2 = await mount(
			[dashboard("d1", 1)],
			{ request: "gone" },
			vi.fn(async () => null),
		);
		expect(m2.container.querySelector('[role="status"]')?.textContent).toBe(
			note,
		);

		let offline = true;
		const retryLookup = vi.fn(async () => {
			if (offline) throw new Error("offline");
			return null;
		});
		const m3 = await mount([], { request: "gone" }, retryLookup);
		expect(m3.container.textContent).toContain(
			"The linked request could not be loaded.",
		);
		offline = false;
		await click(findButton(m3.container, "Retry"));
		expect(retryLookup).toHaveBeenCalledTimes(2);
		expect(m3.container.textContent).toContain(note);
	});

	it("re-queries on workspace change, ignores stale answers, and waits while pending", async () => {
		const first = vi.fn(async () => null);
		const second = vi.fn(async () => entry("old", 600));
		const m1 = await mount([entry("a1", 1)], { request: "old" }, first);
		expect(m1.container.textContent).toContain(note);
		await m1.rerender({ request: "old" }, second);
		expect(m1.current()).toContain("tool_old");

		let answer!: (value: Entry | null) => void;
		const race = vi.fn(
			(input: { id: string }) =>
				new Promise<Entry | null>((r) =>
					input.id === "first" ? (answer = r) : r(null),
				),
		);
		const m2 = await mount([entry("a1", 1)], { request: "first" }, race);
		await m2.rerender({ request: "second" });
		await act(async () => answer(entry("first", 600)));
		expect(m2.current()).toBeNull();

		const pendingLookup = vi.fn(async () => entry("old", 600));
		const m3 = await mount(
			[entry("a1", 1)],
			{ request: "old" },
			pendingLookup,
			true,
		);
		expect(pendingLookup).not.toHaveBeenCalled();
		await m3.rerender({ request: "old" }, pendingLookup, false);
		expect(m3.current()).toContain("tool_old");
	});
});
