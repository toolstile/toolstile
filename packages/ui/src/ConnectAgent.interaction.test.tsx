// @vitest-environment happy-dom
import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, renderDom, setupDomCleanup, typeInto } from "./test-helpers";
import { type ComputerSetup, ConnectAgentDialog } from "./ConnectAgent";

setupDomCleanup();
afterEach(() => {
	hostSteps.mockClear();
	vi.useRealTimers();
});

type Agent = { id: string; label: string; deviceId?: string; revoked: boolean };
type Device = { id: string; label: string; revoked: boolean };
const existing: Agent = { id: "a1", label: "Codex", revoked: false };
const hostSteps = vi.fn((app: { id: string; label: string }) => [
	{
		text: `Set up ${app.label}.`,
		code: `setup-tool --enable ${app.id}`,
		codeKind: "command",
	},
]);
const computerSetup: ComputerSetup = {
	label: "Setup tool",
	description: "Sets up agents on this computer.",
	clients: ["claude-code"],
	steps: hostSteps,
};

type Setter<T> = { current: (value: T) => void };
const setter = <T,>(): Setter<T> => ({ current: () => undefined });

async function mount(
	options: {
		reload?(): Promise<void>;
		grant?(agentId: string): void;
		agents?: Agent[];
		devices?: Device[];
		setAgents?: Setter<Agent[]>;
		setDevices?: Setter<Device[]>;
	} = {},
) {
	function Host() {
		const [agents, setAgents] = useState(options.agents ?? []);
		const [devices, setDevices] = useState(options.devices ?? []);
		if (options.setAgents) options.setAgents.current = setAgents;
		if (options.setDevices) options.setDevices.current = setDevices;
		return (
			<ConnectAgentDialog
				endpoint="https://gateway.example/mcp"
				agents={agents}
				devices={devices}
				reload={options.reload ?? (async () => undefined)}
				computerSetup={computerSetup}
				onClose={() => undefined}
				onCreateToken={() => undefined}
				onGrantAccess={options.grant ?? (() => undefined)}
			/>
		);
	}
	await renderDom(<Host />);
}

const control = (label: string) => {
	const match = Array.from(document.querySelectorAll("button, a")).find((el) =>
		el.textContent?.trim().startsWith(label),
	);
	if (!(match instanceof HTMLElement)) throw new Error(`No ${label} control`);
	return match;
};
const search = (value: string) =>
	typeInto(
		document.querySelector<HTMLInputElement>('input[type="search"]')!,
		value,
	);
const heading = () => document.querySelector("h3")?.textContent ?? "";

describe("connect an agent", () => {
	it("filters apps, offers host setup first, polls, and handles arrival + focus", async () => {
		vi.useFakeTimers();
		const reload = vi.fn(async () => undefined);
		const grant = vi.fn();
		const setAgents = setter<Agent[]>();
		await mount({ reload, grant, agents: [existing], setAgents });
		await search("claude");
		expect(document.body.textContent).toContain("Claude Desktop");
		expect(document.body.textContent).not.toContain("Cursor");

		await click(control("Claude Code"));
		expect(document.body.textContent).toContain("Setup tool (recommended)");
		expect(hostSteps).toHaveBeenCalledWith({
			id: "claude-code",
			label: "Claude Code",
		});
		await click(control("Claude Code only"));
		expect(document.body.textContent).toContain(
			"claude mcp add --transport http toolstile",
		);
		await click(control("Connecting from a machine you reach over SSH?"));
		expect(document.body.textContent).toContain("&device_name=");

		await act(async () => {
			await vi.advanceTimersByTimeAsync(5000);
		});
		expect(reload).toHaveBeenCalledTimes(1);

		await act(async () =>
			setAgents.current([
				existing,
				{ id: "a2", label: "Claude Code", revoked: false },
			]),
		);
		expect(heading()).toBe("Claude Code signed in");
		await click(control("Choose what it can use"));
		expect(grant).toHaveBeenCalledWith("a2");
		await click(control("Connect another agent"));
		expect(document.activeElement).toBe(
			document.querySelector('input[type="search"]'),
		);
	});

	it("shows popular apps first, toggles all apps, and skips polling for token apps", async () => {
		vi.useFakeTimers();
		const reload = vi.fn(async () => undefined);
		await mount({ reload });
		expect(document.querySelector("section h3")?.textContent).toBe("Popular");
		const toggle = control("Show all");
		await click(toggle);
		expect(document.body.textContent).toContain("Cline");
		expect(toggle.textContent).toBe("Show fewer");
		await click(toggle);
		expect(document.body.textContent).not.toContain("Cline");

		await search("n8n");
		await click(control("n8n"));
		expect(document.body.textContent).toContain("Connects with an agent token");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10000);
		});
		expect(reload).not.toHaveBeenCalled();
	});

	it("tracks computer sign-in, arrival on device, and late arrival after Back", async () => {
		const setAgents = setter<Agent[]>();
		const setDevices = setter<Device[]>();
		const old = { id: "d1", label: "Old desktop", revoked: false };
		await mount({ devices: [old], setAgents, setDevices });
		await click(control("Claude Code"));
		await act(async () =>
			setDevices.current([
				old,
				{ id: "d2", label: "Work laptop", revoked: false },
			]),
		);
		expect(
			Array.from(document.querySelectorAll('[role="status"]')).at(-1)
				?.textContent,
		).toBe("Work laptop is signed in. Waiting for Claude Code to be set up.");
		await act(async () =>
			setAgents.current([
				{ id: "a2", label: "Claude Code", deviceId: "d2", revoked: false },
			]),
		);
		expect(heading()).toBe("Claude Code is set up on Work laptop");

		await click(control("Connect another agent"));
		await click(control("Codex"));
		await click(control("Back"));
		await act(async () =>
			setAgents.current([
				{ id: "a2", label: "Claude Code", deviceId: "d2", revoked: false },
				{ id: "late", label: "Codex", revoked: false },
			]),
		);
		expect(heading()).toBe("Codex was added");
	});
});
