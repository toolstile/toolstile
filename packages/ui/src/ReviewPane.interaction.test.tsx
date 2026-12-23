// @vitest-environment happy-dom
import type { ApprovalList } from "@toolstile/api/approval-contract";
import type { ToolReviewSummary } from "@toolstile/api/tool-review-contract";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import {
	click,
	findButton,
	flush,
	renderDom,
	setupDomCleanup,
} from "./test-helpers";
import { ApprovalPanel, type ApprovalView } from "./ApprovalPanel";
import { reviewPane } from "./ReviewPane.styles";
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
