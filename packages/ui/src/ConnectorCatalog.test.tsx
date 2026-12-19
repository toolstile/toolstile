// @vitest-environment happy-dom
import {
	type ConnectorCatalogEntry,
	connectorCategories,
} from "@toolstile/api/connectors";
import type {
	ConnectConnectorInput,
	ConnectionPreview,
} from "@toolstile/api/contract";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	click,
	findButton,
	hasButton,
	makeCatalogEntry,
	makeConnection,
	renderDom,
	setupDomCleanup,
	typeInto,
} from "./test-helpers";
import {
	ConnectorCatalog,
	ConnectorConnectionForm,
	type ConnectorConnectionFormProps,
} from "./ConnectorCatalog";
import { leaveForSignIn, refreshOnReturn } from "./provider-sign-in";
import { UpstreamSignIn } from "./UpstreamSignIn";

setupDomCleanup();

const REQ_ID = "00000000-0000-4000-8000-000000000001";
const found = (
	overrides: Partial<ConnectionPreview> = {},
): ConnectionPreview => ({
	url: "https://mcp.tracker.example.test/mcp",
	transport: "http",
	authentication: "oauth",
	status: "authentication required",
	...overrides,
});

async function mountForm(
	definition: ConnectorCatalogEntry,
	preview: ConnectorConnectionFormProps["preview"] = async () => found(),
) {
	const onSubmit = vi.fn<ConnectorConnectionFormProps["onSubmit"]>(
		async () => undefined,
	);
	const previewMock = vi.fn(preview);
	const { body, rerender } = await renderDom(
		<ConnectorConnectionForm
			definition={definition}
			requestId={REQ_ID}
			preview={previewMock}
			onClose={() => undefined}
			onSubmit={onSubmit}
		/>,
	);
	return { body, rerender, onSubmit, preview: previewMock };
}

const tile = (body: HTMLElement, name: string) => {
	const match = body.querySelector<HTMLButtonElement>(
		`button[aria-label="Connect ${name}"]`,
	);
	if (!match) throw new Error(`No tile "${name}"`);
	return match;
};

async function submit(body: HTMLElement) {
	await act(async () => {
		body
			.querySelector("form")
			?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
}

const catalogConn = (status: string) =>
	makeConnection({
		url: "https://mcp.tracker.example.test/mcp",
		authentication: "oauth",
		status,
	});

describe("ConnectorConnectionForm", () => {
	it("shows the catalog address read-only, signs in with one submit, and switches to API key", async () => {
		const { body, onSubmit, preview } = await mountForm(makeCatalogEntry());
		expect(body.querySelector("[role=combobox]")).toBeNull();
		expect(body.querySelector("code")?.textContent).toBe(
			"https://mcp.tracker.example.test/mcp",
		);
		expect(findButton(body, "Continue to sign in").type).toBe("submit");
		await submit(body);
		expect(preview).toHaveBeenCalledWith(
			"https://mcp.tracker.example.test/mcp",
		);
		expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
			url: "https://mcp.tracker.example.test/mcp",
			transport: "http",
			authentication: "oauth",
			headers: {},
			suggestionId: "tracker",
		});

		await click(findButton(body, "Use an API key instead"));
		expect(hasButton(body, "Use browser sign-in instead")).toBe(true);
		const key = body.querySelector<HTMLInputElement>('input[name="apiKey"]');
		expect(key?.required).toBe(true);
		if (key) key.value = "secret-token";
		await submit(body);
		expect(onSubmit.mock.calls[1]?.[0]).toMatchObject({
			authentication: "headers",
			headers: { Authorization: "Bearer secret-token" },
		});
	});

	it.each([
		{
			methods: ["oauth"] as const,
			hasKey: false,
			required: false,
			hasSwitch: false,
		},
		{
			methods: ["none", "bearer"] as const,
			hasKey: true,
			required: false,
			hasSwitch: false,
		},
		{
			methods: ["bearer", "none"] as const,
			hasKey: true,
			required: true,
			hasSwitch: true,
		},
	])(
		"configures auth methods $methods",
		async ({ methods, hasKey, required, hasSwitch }) => {
			const { body } = await mountForm(
				makeCatalogEntry({ authMethods: [...methods] }),
			);
			expect(body.textContent?.includes("instead")).toBe(hasSwitch);
			const key = body.querySelector<HTMLInputElement>('input[name="apiKey"]');
			expect(Boolean(key)).toBe(hasKey);
			if (key) expect(key.required).toBe(required);
		},
	);

	it("applies settings fields to the shown and checked address", async () => {
		const { body, preview } = await mountForm(
			makeCatalogEntry({
				authMethods: ["oauth"],
				fields: [
					{
						name: "project",
						label: "Project",
						kind: "identifier",
						required: true,
						help: "The project to use.",
					},
				],
			}),
		);
		await submit(body);
		expect(body.querySelector("[role=alert]")?.textContent).toContain(
			"Project is required",
		);
		expect(preview).not.toHaveBeenCalled();
		const input = body.querySelector<HTMLInputElement>("form input");
		if (input) await typeInto(input, "alpha");
		expect(body.querySelector("code")?.textContent).toBe(
			"https://mcp.tracker.example.test/mcp?project=alpha",
		);
		await submit(body);
		expect(preview).toHaveBeenCalledWith(
			"https://mcp.tracker.example.test/mcp?project=alpha",
		);
	});

	it("handles check/redirect/save errors, retries without re-checking, and unlocks on pageshow", async () => {
		let attempt = 0;
		const { body, onSubmit, preview } = await mountForm(
			makeCatalogEntry(),
			async () => {
				attempt += 1;
				if (attempt === 1) throw new Error("Network is down");
				if (attempt === 2) return found({ status: "needs attention" });
				if (attempt === 3)
					return found({ url: "https://mcp.tracker.example.test/sse" });
				return found();
			},
		);
		await submit(body);
		expect(body.querySelector("[role=alert]")?.textContent).toBe(
			"Network is down",
		);
		await submit(body);
		expect(body.querySelector("[role=alert]")?.textContent).toContain(
			"could not reach",
		);
		await submit(body);
		expect(body.querySelector("[role=alert]")?.textContent).toContain(
			"Custom URL",
		);
		expect(onSubmit).not.toHaveBeenCalled();

		onSubmit.mockRejectedValueOnce(new Error("Connection lost"));
		await submit(body);
		expect(body.querySelector("[role=alert]")?.textContent).toBe(
			"Connection lost",
		);
		onSubmit.mockResolvedValueOnce(true);
		await submit(body);
		expect(preview).toHaveBeenCalledTimes(4);
		expect(onSubmit.mock.calls[1]?.[0]).toEqual(onSubmit.mock.calls[0]?.[0]);
		expect(findButton(body, "Opening provider…").disabled).toBe(true);
		await act(async () => {
			window.dispatchEvent(
				Object.assign(new Event("pageshow"), { persisted: true }),
			);
		});
		expect(findButton(body, "Continue to sign in").disabled).toBe(false);
	});

	it("saves a key-protected server even when anonymous check fails", async () => {
		const { body, onSubmit } = await mountForm(
			makeCatalogEntry({ authMethods: ["bearer"] }),
			async () => {
				throw new Error("Refused");
			},
		);
		const key = body.querySelector<HTMLInputElement>('input[name="apiKey"]');
		if (key) key.value = "secret-token";
		await submit(body);
		expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
			authentication: "headers",
			headers: { Authorization: "Bearer secret-token" },
		});
		expect("transport" in (onSubmit.mock.calls[0]?.[0] ?? {})).toBe(false);
	});

	it("locks host extras while submitting or saved", async () => {
		const seen: boolean[] = [];
		let finish: (value: boolean | undefined) => void = () => undefined;
		const formProps = {
			definition: makeCatalogEntry(),
			requestId: REQ_ID,
			preview: async () => found(),
			onClose: () => undefined,
		};
		const { body, rerender } = await renderDom(
			<ConnectorConnectionForm
				{...formProps}
				onSubmit={() => new Promise((r) => (finish = r))}
			>
				{(_, locked) => (seen.push(locked), null)}
			</ConnectorConnectionForm>,
		);
		expect(seen.at(-1)).toBe(false);
		await submit(body);
		expect(seen.at(-1)).toBe(true);
		await act(async () => finish(undefined));
		expect(seen.at(-1)).toBe(false);
		await rerender(
			<ConnectorConnectionForm
				{...formProps}
				saved
				onSubmit={async () => undefined}
			>
				{(_, locked) => (seen.push(locked), null)}
			</ConnectorConnectionForm>,
		);
		expect(seen.at(-1)).toBe(true);
	});
});

describe("UpstreamSignIn", () => {
	it("asks for replacement only when authenticated or server requests confirmation", async () => {
		const start = vi.fn(async () => {
			throw new Error(
				"Confirm replacement of this account's authentication before reconnecting",
			);
		});
		const { body, rerender } = await renderDom(
			<UpstreamSignIn
				connection={catalogConn("authentication required")}
				api={{ startConnectionOAuth: start } as never}
				onClose={() => undefined}
			/>,
		);
		expect(body.textContent).not.toContain("replacing");
		await submit(body);
		expect(start).toHaveBeenCalledWith(
			expect.objectContaining({ confirmAccountReplacement: false }),
		);
		expect(body.textContent).toContain("replacing this connection's");
		await rerender(
			<UpstreamSignIn
				connection={catalogConn("authenticated")}
				api={{ startConnectionOAuth: start } as never}
				onClose={() => undefined}
			/>,
		);
		expect(body.textContent).toContain("replacing this connection's");
	});

	it("shows why going straight to the provider failed, with client settings open when needed", async () => {
		const { body } = await renderDom(
			<UpstreamSignIn
				connection={catalogConn("authentication required")}
				api={{ startConnectionOAuth: vi.fn() } as never}
				onClose={() => undefined}
				failure={{ message: "Register an OAuth app first.", needsClient: true }}
			/>,
		);
		expect(body.querySelector('[role="alert"]')?.textContent).toBe(
			"Register an OAuth app first.",
		);
		expect(body.querySelector("details")?.open).toBe(true);
	});
});

describe("ConnectorCatalog dialog", () => {
	const baseProps = (entries: ConnectorCatalogEntry[]) => ({
		scopeKey: "user",
		connections: [],
		onClose: vi.fn(),
		onCustom: vi.fn(),
		onCreated: vi.fn<() => Promise<boolean | undefined>>(async () => undefined),
		connect: vi.fn(),
		api: {
			connectorCatalog: vi.fn(async () => entries),
			previewConnection: vi.fn(async () => found()),
		} as never,
		renderConnectionForm: (
			options: Omit<ConnectorConnectionFormProps, "children">,
		) => <ConnectorConnectionForm {...options} />,
	});

	it("shows Needs sign-in vs Connected, filters by search/category, and opens Custom URL", async () => {
		const tracker = makeCatalogEntry({ featured: true });
		const wiki = makeCatalogEntry({
			slug: "wiki",
			name: "Wiki",
			categories: ["productivity"],
			keywords: ["notes"],
			endpoint: "https://mcp.wiki.example.test/mcp",
		});
		const props = baseProps([tracker, wiki]);
		const { body, rerender } = await renderDom(
			<ConnectorCatalog
				{...props}
				connections={[catalogConn("authentication required")]}
			/>,
		);
		expect(body.textContent).toContain("Needs sign-in");
		await rerender(
			<ConnectorCatalog
				{...props}
				connections={[catalogConn("authenticated")]}
			/>,
		);
		expect(body.textContent).toContain("Connected");
		const tiles = () =>
			Array.from(body.querySelectorAll("[data-catalog-tile]")).map(
				(el) => el.textContent,
			);
		expect(tiles()).toEqual(["TrackerConnected"]);
		const search = body.querySelector<HTMLInputElement>(
			'input[type="search"]',
		)!;
		await typeInto(search, "notes");
		expect(tiles()).toEqual(["Wiki"]);
		await typeInto(search, "");
		const prod = Array.from(
			body.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
		).find((el) =>
			el.textContent?.startsWith(connectorCategories.productivity),
		)!;
		await click(prod);
		expect(tiles()).toEqual(["Wiki"]);
		await click(findButton(body, "Custom URL"));
		expect(props.onCustom).toHaveBeenCalledTimes(1);
	});

	it("hands off saved connections, cancels on scope change, and locks retries", async () => {
		const tracker = makeCatalogEntry({
			featured: true,
			authMethods: ["bearer", "oauth"],
		});
		const created = {
			id: "c9",
			label: "Tracker",
			transport: "http" as const,
			authentication: "headers" as const,
			status: "reachable",
		};
		const props = {
			...baseProps([tracker]),
			onCreated: vi
				.fn<() => Promise<boolean | undefined>>()
				.mockRejectedValueOnce(new Error("Could not load connections"))
				.mockResolvedValue(undefined),
			connect: vi.fn(async (_input: ConnectConnectorInput) => created),
		};
		const { body, rerender } = await renderDom(
			<ConnectorCatalog {...props} scopeKey="one" />,
		);
		await click(tile(body, "Tracker"));
		const key = body.querySelector<HTMLInputElement>('input[name="apiKey"]');
		if (key) key.value = "first-key";
		await submit(body);
		expect(body.querySelector("[role=alert]")?.textContent).toBe(
			"Could not load connections",
		);
		expect(body.querySelector('input[name="apiKey"]')).toBeNull();
		await click(findButton(body, "Finish"));
		expect(props.connect).toHaveBeenCalledTimes(1);
		expect(props.onClose).toHaveBeenCalledTimes(1);

		// Scope change during check cancels connect.
		let finishPreview: (value: ConnectionPreview) => void = () => undefined;
		const props2 = {
			...baseProps([
				makeCatalogEntry({ featured: true, authMethods: ["oauth"] }),
			]),
			api: {
				connectorCatalog: vi.fn(async () => [
					makeCatalogEntry({ featured: true, authMethods: ["oauth"] }),
				]),
				previewConnection: vi.fn(
					() => new Promise<ConnectionPreview>((r) => (finishPreview = r)),
				),
			} as never,
		};
		await rerender(<ConnectorCatalog {...props2} scopeKey="one" />);
		await click(tile(body, "Tracker"));
		await submit(body);
		await rerender(<ConnectorCatalog {...props2} scopeKey="two" />);
		await act(async () => finishPreview(found()));
		expect(props2.connect).not.toHaveBeenCalled();
	});
});

describe("provider sign-in helpers", () => {
	it("leaveForSignIn handles stale, left, and failed outcomes", async () => {
		const assign = vi
			.spyOn(window.location, "assign")
			.mockImplementation(() => undefined);
		let current = true;
		expect(
			await leaveForSignIn(
				async () => (
					(current = false),
					{ url: "https://provider.example.test/authorize" }
				),
				() => current,
			),
		).toBe("stale");
		expect(assign).not.toHaveBeenCalled();
		current = true;
		expect(
			await leaveForSignIn(
				async () => ({ url: "https://provider.example.test/authorize" }),
				() => current,
			),
		).toBe("left");
		expect(assign).toHaveBeenCalledWith(
			"https://provider.example.test/authorize",
		);
		const failure = new Error("No client");
		const onFailure = vi.fn();
		expect(
			await leaveForSignIn(
				async () => {
					throw failure;
				},
				() => current,
				onFailure,
			),
		).toBe("failed");
		expect(onFailure).toHaveBeenCalledWith(failure);
		assign.mockRestore();
	});

	it("refreshOnReturn reloads once on persisted pageshow", () => {
		const reload = vi.fn(async () => undefined);
		refreshOnReturn(reload);
		window.dispatchEvent(
			Object.assign(new Event("pageshow"), { persisted: false }),
		);
		expect(reload).not.toHaveBeenCalled();
		refreshOnReturn(reload);
		window.dispatchEvent(
			Object.assign(new Event("pageshow"), { persisted: true }),
		);
		window.dispatchEvent(
			Object.assign(new Event("pageshow"), { persisted: true }),
		);
		expect(reload).toHaveBeenCalledTimes(1);
	});
});
