// @vitest-environment happy-dom
import type { ManagementClient } from "@toolstile/api/client";
import type { Snapshot } from "@toolstile/api/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	makeAgent,
	makeConnection,
	makeSnapshot,
	renderDom,
	setupDomCleanup,
} from "./test-helpers";
import { AccessPage } from "./AccessPage";
import { ConnectionsPage } from "./ConnectionsPage";
import { Dashboard } from "./Dashboard";

setupDomCleanup();
afterEach(() => localStorage.clear());

const conn = (
	status: string,
	extra: Partial<Snapshot["connections"][number]> = {},
) => makeConnection({ id: "c-new", status, ...extra });
const existing = conn("reachable", {
	id: "c-old",
	url: "https://old.example.test/mcp",
});
const snap = (connections: Snapshot["connections"], withAgent = false) =>
	makeSnapshot({
		connections,
		devices: withAgent ? [{ id: "d1", label: "Laptop", revoked: false }] : [],
		agents: withAgent ? [makeAgent()] : [],
	});

async function mountDashboard(
	verify: ManagementClient["verify"],
	initialData: Snapshot,
	initialOauth?: { status: "connected"; connectionId: string },
) {
	const api = { verify } as unknown as ManagementClient;
	const node = (
		data: Snapshot,
		oauth?: { status: "connected"; connectionId: string },
		section: "connections" | "access" = "connections",
	) => (
		<Dashboard
			section={section}
			onNavigate={() => undefined}
			renderNavigationLink={() => null}
			modal={null}
			onDialogChange={() => undefined}
			accessView={{}}
			onAccessViewChange={() => undefined}
			renderAccessLink={() => null}
			everyoneAccess={undefined}
			data={data}
			api={api}
			connectionRequests={{
				previewConnection: vi.fn(),
				connectConnector: vi.fn(),
			}}
			reload={async () => undefined}
			renderAccountMenu={() => null}
			connectionAccessSummary={() => ""}
			onSignOut={() => undefined}
			oauthStatus={oauth?.status}
			oauthConnectionId={oauth?.connectionId}
		>
			{section === "access" ? <AccessPage /> : <ConnectionsPage />}
		</Dashboard>
	);
	const { rerender } = await renderDom(node(initialData, initialOauth));
	return (
		data: Snapshot,
		oauth?: { status: "connected"; connectionId: string },
		section: "connections" | "access" = "connections",
	) => rerender(node(data, oauth, section));
}

const rowText = () =>
	document.querySelector('[data-connection-row="c-new"]')?.textContent ?? "";

describe("tools of new connections", () => {
	it("loads once when a new connection becomes reachable after approval", async () => {
		const verify = vi.fn(async () => ({
			tools: [],
			resources: [],
			prompts: [],
		}));
		const update = await mountDashboard(verify, snap([existing]));
		await update(snap([existing, conn("approval pending")]));
		expect(verify).not.toHaveBeenCalled();
		await update(snap([existing, conn("reachable")]));
		await update(snap([existing, conn("reachable")]));
		expect(verify).toHaveBeenCalledTimes(1);
		expect(verify).toHaveBeenCalledWith({ id: "c-new" });
	});

	it("skips checks for members without canCheckTools and treats 403 as skipped, not failed", async () => {
		const forbidden = vi.fn(async () => {
			throw Object.assign(new Error("Unavailable or access denied"), {
				code: "FORBIDDEN",
				status: 403,
			});
		});
		const contributor = conn("authenticated", { canCheckTools: false });
		const update = await mountDashboard(forbidden, snap([contributor], true), {
			status: "connected",
			connectionId: "c-new",
		});
		expect(document.body.textContent).toContain("Tracker is signed in.");
		await update(snap([contributor], true), undefined, "access");
		expect(document.body.textContent).toContain("Writer");
		expect(forbidden).not.toHaveBeenCalled();

		const unknown = conn("authenticated");
		await update(snap([unknown], true), undefined, "access");
		await update(snap([unknown], true), undefined, "access");
		expect(forbidden).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("Try again");
		await update(snap([unknown], true));
		expect(rowText()).toContain("Connected");
		expect(rowText()).not.toMatch(/Unreachable|Needs/);
	});
});
