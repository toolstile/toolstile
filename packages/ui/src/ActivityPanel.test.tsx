import type { ManagementClient } from "@toolstile/api/client";
import type { Snapshot } from "@toolstile/api/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { makeSnapshot } from "./test-helpers";
import { ActivityPanel, type ActivityView } from "./ActivityPanel";
import { QueryProvider } from "./Query";

type Entry = Snapshot["activity"][number];
const entry = (id: string, patch: Partial<Entry> = {}): Entry => ({
	id,
	agent: "Claude Code",
	connection: "deepwiki.com",
	origin: "agent",
	method: "tools/call",
	target: "ask_wiki_question",
	outcome: "forwarded",
	durationMs: 120,
	createdAt: new Date(
		Date.now() - (Number(id.replace(/\D/g, "")) || 0) * 60_000,
	).toISOString(),
	...patch,
});
const dashboard = (id: string) =>
	entry(id, {
		agent: "Dashboard",
		origin: "dashboard",
		method: "tools/list",
		target: null,
	});
const render = (activity: Entry[], view: ActivityView = {}) =>
	renderToStaticMarkup(
		<QueryProvider>
			<ActivityPanel
				data={makeSnapshot({
					connections: [],
					devices: [],
					agents: [],
					activity,
				})}
				api={{} as ManagementClient}
				view={view}
				onViewChange={() => undefined}
				onNavigate={() => undefined}
			/>
		</QueryProvider>,
	);
const segments = (html: string, label: string) =>
	[
		...(
			html.match(new RegExp(`<nav aria-label="${label}">(.*?)</nav>`))?.[1] ??
			""
		).matchAll(/<button[^>]*>([^<]*)<span>(\d+)<\/span>/g),
	].map(([, name, count]) => `${name} ${count}`);

const mixed = [
	entry("a1"),
	dashboard("d2"),
	entry("a3", { outcome: "denied", target: "write_page" }),
	dashboard("d4"),
	dashboard("d5"),
];

describe("activity panel", () => {
	it("filters dashboard requests by default, shows all on request, and handles dashboard-only empty state", () => {
		const html = render(mixed);
		expect(segments(html, "Source")).toEqual(["Agents 2", "All 5"]);
		expect(segments(html, "Outcome")).toEqual([
			"All 2",
			"Forwarded 1",
			"Denied 1",
			"Errors 0",
			"Needs approval 0",
		]);
		expect(html).not.toContain(">Dashboard<");
		expect(html).toContain("3 dashboard checks hidden");

		const all = render(mixed, { source: "all" });
		expect(segments(all, "Outcome")[0]).toBe("All 5");
		expect(all).toContain(">Dashboard<");

		const onlyDash = render([dashboard("d1"), dashboard("d2")]);
		expect(onlyDash).toContain("No agent has made a request yet");
		expect(onlyDash).not.toContain("<table");
	});

	it("names why a connection failed and counts it as an error", () => {
		const html = render([
			entry("a1", { outcome: "address_refused", method: "initialize" }),
			entry("a2", { outcome: "sign_in_failed", method: "initialize" }),
			entry("a3"),
		]);
		expect(html).toContain("Address not allowed");
		expect(html).toContain("Sign-in failed");
		expect(segments(html, "Outcome")).toContain("Errors 2");
	});

	it("marks linked requests across pages, switches to All for linked dashboard rows, and waits for missing ones", () => {
		const activity = Array.from({ length: 60 }, (_, i) =>
			entry(`a${i}`, { target: `tool_${i}` }),
		);
		const paged = render(activity, { request: "a30" });
		expect(paged).toMatch(/<tr aria-current="true">.*?tool_30</);
		expect(paged).toContain("Page 2 of 3");
		expect(render(activity, { request: "a30", page: 1 })).not.toContain(
			'aria-current="true"',
		);

		const linkedDash = render(mixed, { request: "d4" });
		expect(linkedDash).toContain('<tr aria-current="true">');
		expect(linkedDash).toMatch(/<button type="button" aria-current="page">All/);

		const missing = render(mixed, { request: "missing" });
		expect(missing).not.toContain('aria-current="true"');
		expect(missing).not.toContain("The linked request is no longer available");
	});
});
