import { notifyManager } from "@tanstack/react-query";
import type { ConnectorCatalogEntry } from "@toolstile/api/connectors";
import type { Snapshot } from "@toolstile/api/contract";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, vi } from "vitest";
import { createAppQueryClient, QueryProvider } from "./Query";
import type { SetupState } from "./setup-contract";

notifyManager.setScheduler((callback) => queueMicrotask(callback));

(
	globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
} as unknown as typeof ResizeObserver;

vi.mock("@stylexjs/stylex", () => ({
	create: <T,>(value: T) => value,
	defineVars: <T,>(value: T) => value,
	keyframes: () => "",
	firstThatWorks: (value: string) => value,
	defaultMarker: () => ({}),
	when: { ancestor: () => ":hover" },
	props: () => ({}),
}));

let activeRoot: Root | undefined;

export function setupDomCleanup() {
	afterEach(() => {
		act(() => activeRoot?.unmount());
		activeRoot = undefined;
		document.body.innerHTML = "";
	});
}

const flushMicrotasks = async () => {
	for (let i = 0; i < 6; i++) await Promise.resolve();
};

export async function renderDom(node: ReactNode) {
	const container = document.createElement("div");
	document.body.append(container);
	const queryClient = createAppQueryClient();
	const wrap = (content: ReactNode) => (
		<QueryProvider client={queryClient}>{content}</QueryProvider>
	);
	activeRoot = createRoot(container);
	await act(async () => {
		activeRoot?.render(wrap(node));
		await flushMicrotasks();
	});
	return {
		container,
		body: document.body,
		queryClient,
		rerender: (next: ReactNode) =>
			act(async () => {
				activeRoot?.render(wrap(next));
				await flushMicrotasks();
			}),
		renderRaw: (next: ReactNode) => activeRoot?.render(wrap(next)),
		unmount: () => {
			act(() => activeRoot?.unmount());
			activeRoot = undefined;
		},
	};
}

export const flush = () => act(flushMicrotasks);

/** Hides or shows the tab, as switching browser tabs does. */
export function setTabHidden(hidden: boolean) {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		value: hidden ? "hidden" : "visible",
	});
	document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}

export function findButton(root: ParentNode, text: string) {
	const match = Array.from(root.querySelectorAll("button")).find(
		(element) => element.textContent?.trim() === text,
	);
	if (!match) throw new Error(`No button "${text}"`);
	return match;
}

export const hasButton = (root: ParentNode, text: string) =>
	Array.from(root.querySelectorAll("button")).some(
		(element) => element.textContent?.trim() === text,
	);

export async function click(element: Element) {
	await act(async () => {
		element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

export async function typeInto(
	input: HTMLInputElement | HTMLTextAreaElement,
	value: string,
) {
	const proto =
		input instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	await act(async () => {
		setter?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

export const makeConnection = (
	overrides: Partial<Snapshot["connections"][number]> = {},
): Snapshot["connections"][number] => ({
	id: "c1",
	label: "Tracker",
	url: "https://tracker.example.test/mcp",
	transport: "http",
	status: "reachable",
	authentication: "headers",
	canManageAuthentication: true,
	...overrides,
});

export const makeAgent = (
	overrides: Partial<Snapshot["agents"][number]> = {},
): Snapshot["agents"][number] => ({
	id: "a1",
	label: "Writer",
	deviceId: "d1",
	revoked: false,
	expiresAt: null,
	canTest: true,
	...overrides,
});

export const makeSnapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
	user: { name: "Test", email: "test@example.test", operator: false },
	connections: [makeConnection()],
	devices: [{ id: "d1", label: "Laptop", revoked: false }],
	agents: [makeAgent()],
	grants: [],
	activity: [],
	allAgentGrants: [],
	...overrides,
});

export const makeSetupState = (
	overrides: Partial<SetupState> = {},
): SetupState => ({
	status: "active",
	step: "connect",
	client: "claude-code",
	completed: {
		connect: false,
		agent: false,
		access: false,
		verify: false,
		call: false,
	},
	verifiedAt: null,
	firstCall: null,
	...overrides,
});

export const makeCatalogEntry = (
	overrides: Partial<ConnectorCatalogEntry> = {},
): ConnectorCatalogEntry => ({
	slug: "tracker",
	name: "Tracker",
	publisher: "Tracker Inc",
	description: "Track issues.",
	categories: ["development"],
	keywords: [],
	capabilities: ["Find issues"],
	documentation: "https://tracker.example.test/docs",
	endpoint: "https://mcp.tracker.example.test/mcp",
	authMethods: ["oauth", "bearer"],
	fields: [],
	requirements: "A Tracker account.",
	starters: [],
	featured: false,
	logoUrl: null,
	...overrides,
});
