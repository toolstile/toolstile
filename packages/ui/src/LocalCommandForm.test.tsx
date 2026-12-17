// @vitest-environment happy-dom
import type { ManagementClient } from "@toolstile/api/client";
import { expect, it, vi } from "vitest";
import {
	click,
	findButton,
	hasButton,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
} from "./test-helpers";

const toasts = vi.hoisted(() => ({
	success: vi.fn(),
	error: vi.fn(),
	dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ Toaster: () => null, toast: toasts }));

import { Dashboard } from "./Dashboard";
import type { LocalCommandHost } from "./LocalCommandForm";
import { ToastViewport } from "./Toast";

setupDomCleanup();

const data = makeSnapshot({
	user: { name: "Operator", email: "operator@example.test", operator: true },
	connections: [],
	devices: [],
	agents: [],
});

async function mount(
	localCommands?: LocalCommandHost,
	reload: () => Promise<void> = async () => undefined,
) {
	const onDialogChange = vi.fn();
	const node = (scopeKey: string, open: boolean) => (
		<>
			<ToastViewport />
			<Dashboard
				section="connections"
				scopeKey={scopeKey}
				onNavigate={() => rendered.renderRaw(node("/app/connections", false))}
				renderNavigationLink={() => null}
				modal={open ? "connection" : null}
				onDialogChange={onDialogChange}
				accessView={{}}
				onAccessViewChange={() => undefined}
				renderAccessLink={() => null}
				data={data}
				api={{} as ManagementClient}
				connectionRequests={{
					previewConnection: vi.fn(),
					connectConnector: vi.fn(),
				}}
				localCommands={localCommands}
				reload={reload}
				renderAccountMenu={() => null}
				connectionAccessSummary={() => ""}
				onSignOut={() => undefined}
			/>
		</>
	);
	const rendered = await renderDom(node("/app/access", true));
	return { onDialogChange };
}

const setField = (name: string, value: string) => {
	document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
		`[name="${name}"]`,
	)!.value = value;
};

it("offers local command only when provided, validates env lines, and submits parsed args/env", async () => {
	await mount();
	expect(hasButton(document.body, "Run a local command instead")).toBe(false);

	const add = vi.fn(async () => ({ id: "c-local" }));
	const { onDialogChange } = await mount({ add });
	await click(findButton(document.body, "Run a local command instead"));
	expect(document.body.textContent).toContain("Add only commands you trust.");
	setField("command", "uvx");
	setField("env", "=value");
	await click(findButton(document.body, "Add command"));
	expect(add).not.toHaveBeenCalled();
	expect(document.querySelector('[role="alert"]')?.textContent).toContain(
		"NAME=value",
	);

	setField("command", " npx ");
	setField("args", "-y\n\n@modelcontextprotocol/server-everything\n");
	setField("env", "API_KEY=abc=def\nREGION=eu");
	await click(findButton(document.body, "Add command"));
	expect(add).toHaveBeenCalledWith({
		command: "npx",
		args: ["-y", "@modelcontextprotocol/server-everything"],
		env: { API_KEY: "abc=def", REGION: "eu" },
	});
	expect(onDialogChange).toHaveBeenCalledWith(null);
});

it("closes on save while refresh is pending or fails, and toasts both outcomes", async () => {
	toasts.success.mockClear();
	toasts.error.mockClear();
	const add = vi.fn(async () => ({ id: "c-local" }));
	const { onDialogChange } = await mount({ add }, async () => {
		throw new Error("Network down");
	});
	await click(findButton(document.body, "Run a local command instead"));
	setField("command", "uvx");
	await click(findButton(document.body, "Add command"));
	expect(add).toHaveBeenCalledTimes(1);
	expect(document.querySelector('[role="alert"]')).toBeNull();
	expect(onDialogChange).toHaveBeenCalledWith(null);
	expect(toasts.success).toHaveBeenCalledWith(
		"Local command added",
		expect.anything(),
	);
	expect(toasts.error).toHaveBeenCalledWith(
		"Local command added. The page couldn't refresh; reload it to see the latest.",
		expect.anything(),
	);
});
