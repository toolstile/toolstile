import type { Actor, Snapshot } from "@toolstile/api/contract";
import { createSetupService, type SetupRow } from "@toolstile/api/setup-server";
import { describe, expect, it, vi } from "vitest";
import { ORPCError } from "../apps/web/test-support/setup-rpc";
import { emptyRules, type Runtime } from "../packages/gateway/src/index";

const actor: Actor = { userId: "owner", scopeId: "owner" };
const progress: SetupRow = {
	status: "active",
	step: "access",
	client: "codex",
	connectionId: null,
	agentId: null,
	verificationKey: null,
	verifiedAt: null,
};

function fixture() {
	let saved: SetupRow | undefined,
		writes = 0;
	const rules = emptyRules();
	rules.allow.tools = ["read"];
	const data: Snapshot = {
		user: { name: "Owner", email: "owner@example.test", operator: false },
		connections: ["first", "configured"].map((id) => ({
			id,
			label: id,
			url: "https://example.test/mcp",
			transport: "http",
			status: "ready",
			authentication: "headers",
			canManageAuthentication: true,
		})),
		agents: ["first", "configured"].map((id) => ({
			id,
			label: id,
			deviceId: "device",
			revoked: false,
			canTest: true,
			expiresAt: null,
		})),
		devices: [],
		grants: [],
		allAgentGrants: [],
		activity: [],
	};
	const catalog = vi.fn(async () => ({ tools: [] }));
	const calls: {
		agentId: string;
		connectionId: string;
		id: string;
		target: string | null;
		createdAt: Date;
		failed: boolean;
	}[] = [];
	const firstCall = vi.fn(
		async (_a: Actor, input: { agentId: string; connectionId: string }) => {
			const c = calls.find(
				(e) =>
					e.agentId === input.agentId && e.connectionId === input.connectionId,
			);
			return (
				c && {
					id: c.id,
					target: c.target,
					createdAt: c.createdAt,
					failed: c.failed,
				}
			);
		},
	);
	const runtime = vi.fn((_a: Actor, id: string): Runtime => ({
		authenticate: async () => {},
		connections: async () =>
			id === "configured"
				? [
						{
							id: "configured",
							label: "Configured",
							url: "https://example.test/mcp",
							transport: "http",
							headers: {},
							identityKey: "one",
							rules: [rules],
						},
					]
				: [],
		admit: async () => {},
		record: async () => {},
		validateDestination: async () => {},
	}));
	const service = createSetupService({
		read: async () => saved,
		persist: async (_a, row) => {
			writes++;
			saved = row;
		},
		isConnectionReady: (c) => c.status === "ready",
		services: { snapshot: async () => data, agentCatalog: catalog },
		runtime,
		firstCall,
	});
	return {
		service,
		data,
		rules,
		catalog,
		runtime,
		calls,
		firstCall,
		writes: () => writes,
		setRow: (r: SetupRow) => {
			saved = r;
		},
	};
}

describe("setup reconciles access configured outside the guide", () => {
	it("recovers live permitted pairs, retains explicit choices, skips revoked/expired/blocked/unready", async () => {
		const { service, catalog, data, setRow, runtime, rules } = fixture();
		expect(await service.status(actor)).toMatchObject({
			status: "active",
			step: "verify",
			connectionId: "configured",
			agentId: "configured",
			completed: { connect: true, agent: true, access: true, verify: false },
		});
		expect(catalog).not.toHaveBeenCalled();

		setRow({ ...progress, connectionId: "first", agentId: "first" });
		expect(await service.status(actor)).toMatchObject({
			connectionId: "first",
			agentId: "first",
			completed: { access: false },
		});

		setRow({ ...progress, connectionId: "removed", agentId: "removed" });
		data.agents[0].revoked = true;
		runtime.mockClear();
		expect(await service.status(actor)).toMatchObject({
			connectionId: "configured",
			agentId: "configured",
		});
		expect(runtime.mock.calls.every(([, id]) => id !== "first")).toBe(true);
		data.agents[1].expiresAt = "2000-01-01T00:00:00Z";
		expect((await service.status(actor)).completed.access).toBe(false);
		data.agents[1].expiresAt = null;

		rules.allow.tools = [];
		rules.requireApproval = ["write"];
		expect((await service.status(actor)).completed.access).toBe(true);
		rules.block.tools = ["write"];
		expect((await service.status(actor)).completed.access).toBe(false);
		rules.block.tools = [];
		data.connections[1].status = "approval pending";
		expect((await service.status(actor)).completed.access).toBe(false);
	});

	it("preserves skipped/finished, requires verify+firstCall to finish, handles errors and polls read-only", async () => {
		const { service, setRow, runtime, catalog, calls, firstCall, writes } =
			fixture();
		for (const status of ["skipped", "finished"] as const) {
			setRow({ ...progress, status });
			expect(await service.status(actor)).toMatchObject({
				status,
				connectionId: undefined,
				agentId: undefined,
			});
		}
		expect(runtime).not.toHaveBeenCalled();
		setRow({ ...progress, status: "active" });

		runtime.mockImplementationOnce(() => {
			throw new ORPCError("FORBIDDEN");
		});
		expect((await service.status(actor)).completed.access).toBe(true);
		runtime.mockImplementationOnce(() => {
			throw new Error("database unavailable");
		});
		await expect(service.status(actor)).rejects.toThrow("database unavailable");

		const input = {
			connectionId: "configured",
			agentId: "configured",
			client: "codex" as const,
			step: "verify" as const,
			action: "finish" as const,
		};
		await expect(service.save(actor, input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		catalog.mockRejectedValueOnce(new Error("provider unavailable"));
		await expect(service.verify(actor, input)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
		await service.verify(actor, input);
		await expect(service.save(actor, input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});

		calls.push({
			agentId: "first",
			connectionId: "configured",
			id: "other",
			target: "read",
			createdAt: new Date("2026-01-01T00:00:00Z"),
			failed: false,
		});
		expect((await service.status(actor)).completed.call).toBe(false);
		calls.push({
			agentId: "configured",
			connectionId: "configured",
			id: "call",
			target: "read",
			createdAt: new Date("2026-01-02T00:00:00Z"),
			failed: false,
		});
		const before = writes();
		setRow({ ...progress, connectionId: "configured", agentId: "configured" });
		expect(await service.firstCall(actor)).toEqual({
			firstCall: {
				id: "call",
				target: "read",
				createdAt: "2026-01-02T00:00:00.000Z",
				failed: false,
			},
		});
		expect(writes()).toBe(before);
		await service.verify(actor, input);
		expect((await service.save(actor, input)).status).toBe("finished");

		setRow({
			...progress,
			status: "skipped",
			connectionId: "configured",
			agentId: "configured",
		});
		firstCall.mockClear();
		expect((await service.status(actor)).firstCall).toBeNull();
		expect(firstCall).not.toHaveBeenCalled();
	});
});
