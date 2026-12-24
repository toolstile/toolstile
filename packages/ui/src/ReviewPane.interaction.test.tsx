// @vitest-environment happy-dom
import type { ApprovalList } from "@toolstile/api/approval-contract";
import type { ToolReviewSummary } from "@toolstile/api/tool-review-contract";
import { act, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	click,
	findButton,
	flush,
	renderDom,
	setTabHidden,
	setupDomCleanup,
} from "./test-helpers";
import { ApprovalPanel, type ApprovalView } from "./ApprovalPanel";
import { reviewPane } from "./ReviewPane.styles";
import { useNavigationCounts } from "./navigation-counts";
import { ToolReviewPanel } from "./ToolReviewPanel";

setupDomCleanup();

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const link = ({
	children,
	className,
	...props
}: {
	className: string;
	children: ReactNode;
	"aria-current"?: "page";
	"aria-label"?: string;
}) => (
	<a href="#review" className={className} {...props}>
		{children}
	</a>
);

const request = (id: string): ApprovalList["requests"][number] => ({
	id,
	connectionId: "c1",
	connectionLabel: "Tracker",
	agentId: "a1",
	agentLabel: "Writer",
	tool: `tool_${id}`,
	status: "pending",
	createdAt: new Date().toISOString(),
	expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
	canDecide: true,
});

/** The loading parts every review list draws: a hidden label and inert placeholder rows. */
function loadingParts(container: HTMLElement) {
	const placeholder = container.querySelector<HTMLElement>("[inert]");
	return {
		placeholder,
		rows: placeholder?.querySelectorAll("li") ?? [],
		status: container.querySelector('[role="status"]')?.textContent ?? null,
	};
}

function expectInertPlaceholder(placeholder: HTMLElement | null) {
	expect(placeholder?.getAttribute("aria-hidden")).toBe("true");
	expect(
		placeholder?.querySelectorAll("a, button, input, [tabindex]").length,
	).toBe(0);
	expect(placeholder?.textContent?.replace(/Review|View/g, "").trim()).toBe("");
}

async function mountApprovals(
	listApprovals: () => Promise<ApprovalList>,
	view: ApprovalView = {},
): Promise<HTMLElement> {
	const api = {
		listApprovals,
		approvalDetail: () => new Promise(() => undefined),
		decideApproval: () => new Promise(() => undefined),
	};
	const { container } = await renderDom(
		<ApprovalPanel
			api={api as never}
			view={view}
			onViewChange={() => undefined}
			renderLink={link}
			scopeKey="user-1"
		/>,
	);
	return container;
}

describe("review list loading", () => {
	it("draws approval placeholder rows in the list's own row frame while loading", async () => {
		const list = deferred<ApprovalList>();
		const container = await mountApprovals(() => list.promise);
		const { placeholder, rows, status } = loadingParts(container);
		expect(rows).toHaveLength(3);
		expectInertPlaceholder(placeholder);
		expect(status).toBe("Loading approval requests…");
		// The placeholder rows sit in the same card section as the loaded list.
		expect(
			placeholder?.closest('section[aria-label="Approval requests"]'),
		).not.toBeNull();

		list.resolve({ requests: [request("1"), request("2")], total: 2 });
		await flush();
		expect(container.querySelector("[inert]")).toBeNull();
		expect(container.querySelector('[role="status"]')).toBeNull();
		expect(
			container.querySelectorAll('section[aria-label="Approval requests"] li'),
		).toHaveLength(2);
	});

	it("keeps the approvals toolbar in place from loading to an empty list", async () => {
		const list = deferred<ApprovalList>();
		const container = await mountApprovals(() => list.promise);
		const toolbar = container.querySelector(
			'nav[aria-label="Approval status"]',
		)?.parentElement;
		expect(toolbar).toBeTruthy();

		list.resolve({ requests: [], total: 0 });
		await flush();
		expect(container.textContent).toContain("No calls are waiting.");
		// The same toolbar element stays first in the list section; only the list below it changes.
		const section = container.querySelector(
			'section[aria-label="Approval requests"]',
		);
		expect(section?.firstElementChild).toBe(toolbar);
	});

	it("keeps the card's top inset when an empty list drops the card", () => {
		type Box = {
			padding?: unknown;
			paddingBlock?: unknown;
			paddingTop?: unknown;
		};
		const top = (style: Box) =>
			style.paddingTop ?? style.paddingBlock ?? style.padding;
		expect(top(reviewPane.panelFlat as Box)).toBeDefined();
		expect(top(reviewPane.panelFlat as Box)).toBe(top(reviewPane.panel as Box));
	});

	it("draws compact placeholder buttons while a request is under review", async () => {
		const container = await mountApprovals(() => new Promise(() => undefined), {
			approvalId: "r1",
		});
		const { placeholder, rows } = loadingParts(container);
		expect(rows).toHaveLength(3);
		expect(placeholder?.textContent).toBe("");
	});

	it("draws a status badge slot on tabs whose rows show a status", async () => {
		const pending = await mountApprovals(() => new Promise(() => undefined));
		expect(
			loadingParts(pending).placeholder?.querySelectorAll("[title]"),
		).toHaveLength(0);
		document.body.innerHTML = "";
		const history = await mountApprovals(() => new Promise(() => undefined), {
			status: "history",
		});
		expect(
			loadingParts(history).placeholder?.querySelectorAll("[title]"),
		).toHaveLength(3);
	});

	it("stops the placeholder pulse for reduced motion", () => {
		expect(reviewPane.placeholder.animationName).toMatchObject({
			"@media (prefers-reduced-motion: reduce)": "none",
		});
	});

	it("keeps the approvals error and retry", async () => {
		let calls = 0;
		const container = await mountApprovals(() => {
			calls += 1;
			return calls === 1
				? Promise.reject(new Error("Approvals are unavailable."))
				: Promise.resolve({ requests: [request("1")], total: 1 });
		});
		await flush();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"Approvals are unavailable.",
		);
		expect(container.querySelector("[inert]")).toBeNull();
		await click(findButton(container, "Try again"));
		await flush();
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(container.textContent).toContain("tool_1");
	});

	it("draws tool review placeholder rows under a group heading while loading", async () => {
		const summary = deferred<ToolReviewSummary>();
		const api = {
			toolReviewSummary: () => summary.promise,
			toolReviewStatus: () => new Promise(() => undefined),
			setToolReview: () => new Promise(() => undefined),
			acceptToolChanges: () => new Promise(() => undefined),
		};
		const { container } = await renderDom(
			<ToolReviewPanel
				api={api as never}
				view={{}}
				renderLink={link}
				scopeKey="user-1"
			/>,
		);
		const { placeholder, rows, status } = loadingParts(container);
		expect(rows).toHaveLength(3);
		expect(placeholder?.querySelector("h3")).not.toBeNull();
		expectInertPlaceholder(placeholder);
		expect(status).toBe("Loading connections…");

		summary.resolve({
			connections: [
				{ connectionId: "c1", label: "Tracker", enabled: true, pending: 0 },
			],
		});
		await flush();
		expect(container.querySelector("[inert]")).toBeNull();
		expect(container.querySelector('[role="status"]')).toBeNull();
		expect(container.querySelector("h3")?.textContent).toContain("Review on");
		expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1);
	});

	it("keeps tool review rows and the focused switch while a change reloads", async () => {
		const reload = deferred<ToolReviewSummary>();
		let calls = 0;
		const api = {
			toolReviewSummary: () => {
				calls += 1;
				return calls === 1
					? Promise.resolve({
							connections: [
								{
									connectionId: "c1",
									label: "Tracker",
									enabled: false,
									pending: 0,
								},
							],
						})
					: reload.promise;
			},
			toolReviewStatus: () => new Promise(() => undefined),
			setToolReview: () => Promise.resolve(undefined),
			acceptToolChanges: () => new Promise(() => undefined),
		};
		const { container } = await renderDom(
			<ToolReviewPanel
				api={api as never}
				view={{}}
				renderLink={link}
				scopeKey="user-1"
			/>,
		);
		const toggle =
			container.querySelector<HTMLButtonElement>('[role="switch"]');
		toggle?.focus();
		await click(toggle as HTMLButtonElement);
		await flush();
		expect(calls).toBe(2);
		expect(container.querySelector("[inert]")).toBeNull();
		expect(container.querySelector('[role="switch"]')).toBe(toggle);
		expect(document.activeElement).toBe(toggle);

		reload.resolve({
			connections: [
				{ connectionId: "c1", label: "Tracker", enabled: true, pending: 0 },
			],
		});
		await flush();
		// Turned on, the row moves to the "Review on" group.
		expect(
			container.querySelector('[role="switch"]')?.getAttribute("aria-checked"),
		).toBe("true");
	});

	it("keeps the tool reviews error and retry", async () => {
		let calls = 0;
		const api = {
			toolReviewSummary: () => {
				calls += 1;
				return calls === 1
					? Promise.reject(new Error("Tool reviews are unavailable."))
					: Promise.resolve({
							connections: [
								{
									connectionId: "c1",
									label: "Tracker",
									enabled: true,
									pending: 0,
								},
							],
						});
			},
			toolReviewStatus: () => new Promise(() => undefined),
			setToolReview: () => new Promise(() => undefined),
			acceptToolChanges: () => new Promise(() => undefined),
		};
		const { container } = await renderDom(
			<ToolReviewPanel
				api={api as never}
				view={{}}
				renderLink={link}
				scopeKey="user-1"
			/>,
		);
		await flush();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"Tool reviews are unavailable.",
		);
		expect(container.querySelector("[inert]")).toBeNull();
		await click(findButton(container, "Try again"));
		await flush();
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(container.textContent).toContain("Tracker");
	});
});

function Badge({ id, load }: { id: string; load(): Promise<number> }) {
	const counts = useNavigationCounts({ [id]: load }, "user-1");
	return <output>{counts[id]}</output>;
}

describe("waiting approvals", () => {
	afterEach(() => {
		setTabHidden(false);
		vi.useRealTimers();
	});

	const wait = (ms: number) =>
		act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
			for (let i = 0; i < 20; i++) await Promise.resolve();
		});
	/** An approvals page beside its sidebar badge, over a server with these waiting ids. */
	function fixture(...ids: string[]) {
		const state = { waiting: ids, lists: 0 };
		const list = async (input: { status?: string } = {}) => {
			state.lists += 1;
			const requests =
				(input.status ?? "pending") === "pending"
					? state.waiting.map(request)
					: [];
			return { requests, total: requests.length };
		};
		const api = {
			listApprovals: vi.fn(list),
			approvalDetail: vi.fn(async ({ id }: { id: string }) => ({
				...request(id),
				status: state.waiting.includes(id) ? "pending" : "denied",
				parameters: { text: id },
			})),
			decideApproval: vi.fn(async ({ id }: { id: string }) => {
				state.waiting = state.waiting.filter((item) => item !== id);
				return { ok: true };
			}),
		};
		const page = (view: ApprovalView | null) => (
			<>
				<Badge id="approvals" load={async () => state.waiting.length} />
				{view ? (
					<ApprovalPanel
						api={api as never}
						view={view}
						onViewChange={() => undefined}
						renderLink={link}
						scopeKey="user-1"
					/>
				) : null}
			</>
		);
		return { state, api, page };
	}
	const badge = (container: HTMLElement) =>
		container.querySelector("output")?.textContent;
	const rows = (container: HTMLElement) =>
		Array.from(
			container.querySelectorAll(
				'section[aria-label="Approval requests"] li code',
			),
			(row) => row.textContent,
		);

	it("adds new requests to the open list and the sidebar without moving focus", async () => {
		vi.useFakeTimers();
		const { state, page } = fixture("1");
		const { container } = await renderDom(page({ approvalId: "1" }));
		await flush();
		const row = container.querySelector<HTMLElement>("li a");
		const parameters = container.querySelector("textarea");
		row?.focus();
		state.waiting = ["2", "1"];
		await wait(10_000);
		expect(rows(container)).toEqual(["tool_2", "tool_1"]);
		expect(badge(container)).toBe("2");
		expect(document.activeElement).toBe(row);
		expect(container.querySelector("textarea")).toBe(parameters);
	});

	it("counts for the sidebar on every page, but not in a hidden tab", async () => {
		vi.useFakeTimers();
		const { state, page } = fixture("1");
		const { container } = await renderDom(page(null));
		expect(badge(container)).toBe("1");
		state.waiting = ["1", "2"];
		await wait(30_000);
		expect(badge(container)).toBe("2");
		await act(async () => setTabHidden(true));
		state.waiting = [];
		await wait(120_000);
		expect(badge(container)).toBe("2");
		await act(async () => setTabHidden(false));
		await flush();
		expect(badge(container)).toBe("0");
	});

	it("loads the default list once per poll and stops in a hidden tab", async () => {
		vi.useFakeTimers();
		const { state, page } = fixture("1");
		await renderDom(page({}));
		expect(state.lists).toBe(1);
		await wait(10_000);
		expect(state.lists).toBe(2);
		await act(async () => setTabHidden(true));
		await wait(60_000);
		expect(state.lists).toBe(2);
	});

	it("updates the list and the sidebar at once after a decision, also on the next visit", async () => {
		const { api, page } = fixture("1", "2");
		const view = await renderDom(page({ approvalId: "1" }));
		await flush();
		expect(badge(view.container)).toBe("2");
		await click(findButton(view.container, "Deny"));
		await flush();
		expect(rows(view.container)).toEqual(["tool_2"]);
		expect(badge(view.container)).toBe("1");
		await view.rerender(page(null));
		api.listApprovals.mockImplementation(() => new Promise(() => undefined));
		await view.rerender(page({}));
		expect(rows(view.container).filter(Boolean)).toEqual(["tool_2"]);
	});

	it("shows the list again by itself when the reload after a decision fails", async () => {
		vi.useFakeTimers();
		const { api, page } = fixture("1", "2");
		const { container } = await renderDom(page({ approvalId: "1" }));
		await flush();
		const list = api.listApprovals.getMockImplementation();
		const detail = api.approvalDetail.getMockImplementation();
		api.listApprovals.mockRejectedValue(new Error("offline"));
		api.approvalDetail.mockRejectedValue(new Error("offline"));
		await click(findButton(container, "Deny"));
		await flush();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"offline",
		);
		api.listApprovals.mockImplementation(list as never);
		await wait(10_000);
		expect(rows(container)).toEqual(["tool_2"]);
		// The open review does not poll, so it offers its own retry.
		api.approvalDetail.mockImplementation(detail as never);
		await click(findButton(container, "Try again"));
		await flush();
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(container.querySelector("h2")?.textContent).toBe("tool_1");
	});

	it("forgets the old list when the page was left before the decision finished", async () => {
		const { state, api, page } = fixture("1", "2");
		const decision = deferred<{ ok: boolean }>();
		api.decideApproval.mockImplementation(() => decision.promise);
		const view = await renderDom(page({ approvalId: "1" }));
		await flush();
		await click(findButton(view.container, "Approve once"));
		await view.rerender(page(null));
		state.waiting = ["2"];
		decision.resolve({ ok: true });
		await flush();
		expect(badge(view.container)).toBe("1");
		api.listApprovals.mockImplementation(() => new Promise(() => undefined));
		await view.rerender(page({}));
		expect(rows(view.container).filter(Boolean)).toEqual([]);
	});

	it("does not offer a second decision while the first one reloads", async () => {
		const { api, page } = fixture("1");
		const { container } = await renderDom(page({ approvalId: "1" }));
		await flush();
		api.approvalDetail.mockImplementation(() => new Promise(() => undefined));
		await click(findButton(container, "Deny"));
		await flush();
		expect(findButton(container, "Deny").disabled).toBe(true);
		expect(findButton(container, "Approve once").disabled).toBe(true);
	});
});

describe("tool changes waiting for review", () => {
	it("drops the list, the open review and the sidebar count after a change", async () => {
		let pending = 1;
		const change = {
			name: "find",
			digest: "d1",
			observedAt: new Date().toISOString(),
			snapshot: "{}",
		};
		const api = {
			toolReviewSummary: vi.fn(async () => ({
				connections: [
					{ connectionId: "c1", label: "Tracker", enabled: true, pending },
				],
			})),
			toolReviewStatus: vi.fn(async () => ({
				enabled: true,
				enabledAt: new Date().toISOString(),
				canReview: true,
				reviewedCount: 1,
				pendingCount: pending,
				pending: pending ? [change] : [],
			})),
			setToolReview: vi.fn(),
			acceptToolChanges: vi.fn(async () => {
				pending = 0;
			}),
		};
		const page = (open: boolean) => (
			<>
				<Badge id="tool-reviews" load={async () => pending} />
				{open ? (
					<ToolReviewPanel
						api={api as never}
						view={{ connection: "c1" }}
						renderLink={link}
						scopeKey="user-1"
					/>
				) : null}
			</>
		);
		const view = await renderDom(page(true));
		await flush();
		expect(view.container.querySelector("output")?.textContent).toBe("1");
		await click(findButton(view.container, "Accept"));
		await flush();
		expect(view.container.textContent).toContain(
			"Nothing is waiting for review.",
		);
		expect(view.container.querySelector("output")?.textContent).toBe("0");

		await view.rerender(page(false));
		api.toolReviewStatus.mockImplementation(() => new Promise(() => undefined));
		await view.rerender(page(true));
		expect(view.container.textContent).toContain(
			"Nothing is waiting for review.",
		);
	});
});
