import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import {
	type ApprovalBegin,
	type ApprovalRequest,
	ApprovalRequiredError,
	alias,
	approvalRequest,
	canonicalJson,
	emptyRules,
	invoke,
	type Operation,
	openUpstream,
	type Rules,
	type Runtime,
	testAgentTool,
	toolDecision,
	type Upstream,
} from "../packages/gateway/src/index";
import { connectGatewayClient, defined } from "./helpers";

function memoryApprovals() {
	const rows: {
		id: string;
		binding: string;
		status: string;
		operationId?: string;
	}[] = [];
	const requests: ApprovalRequest[] = [];
	const events: string[] = [];
	const expiresAt = new Date(Date.now() + 60_000);
	return {
		rows,
		requests,
		events,
		approve() {
			for (const r of rows) if (r.status === "pending") r.status = "approved";
		},
		approvals: {
			async begin(request, operationId): Promise<ApprovalBegin> {
				requests.push(request);
				const r = rows.find(
					(e) =>
						e.binding === request.binding &&
						["pending", "approved", "claimed", "denied"].includes(e.status),
				);
				if (r?.status === "approved") {
					r.status = "claimed";
					r.operationId = operationId;
					events.push("claim");
					return { kind: "permit", id: r.id };
				}
				if (r)
					return {
						kind:
							r.status === "claimed"
								? "busy"
								: (r.status as "pending" | "denied"),
						id: r.id,
						expiresAt,
					};
				const id = `request-${rows.length + 1}`;
				rows.push({ id, binding: request.binding, status: "pending" });
				return {
					kind: "pending",
					id,
					expiresAt,
					reviewUrl: `/app/approvals/${id}`,
				};
			},
			async release(id, op) {
				const r = rows.find((e) => e.id === id);
				if (r?.status === "claimed" && r.operationId === op)
					r.status = "approved";
				events.push("release");
			},
			async settle(id, op, outcome) {
				const r = rows.find((e) => e.id === id);
				events.push(outcome);
				if (r?.status === "claimed" && r.operationId === op) r.status = outcome;
				else if (
					outcome === "consumed" &&
					!(r?.status === "consumed" && r.operationId === op)
				)
					throw new Error("Approval claim lost");
			},
		} satisfies NonNullable<Runtime["approvals"]>,
	};
}

function fixture(
	opts: {
		rules?: Rules[];
		modern?: boolean;
		continuation?: boolean;
		approvals?: boolean;
	} = {},
) {
	const calls: unknown[] = [],
		wire: Record<string, unknown>[] = [],
		admitted: Operation[] = [],
		recorded: { operation: Operation; outcome: string }[] = [],
		captured: Operation[] = [];
	const handler = createMcpHandler(
		() => {
			const server = new Server(
				{ name: "approval", version: "1" },
				{ capabilities: { tools: {} } },
			);
			server.setRequestHandler("tools/list", async () => ({
				tools: [
					{ name: "search", inputSchema: { type: "object" } },
					{ name: "create_issue", inputSchema: { type: "object" } },
				],
			}));
			server.setRequestHandler("tools/call", async (req) => {
				calls.push(req.params);
				return { content: [{ type: "text", text: "private result" }] };
			});
			return server;
		},
		{ legacy: opts.modern ? "reject" : "stateless" },
	);
	const source: Upstream = {
		id: "11111111-1111-1111-1111-111111111111",
		label: "Tracker",
		url: "https://fixture/mcp",
		transport: "http",
		headers: {},
		identityKey: "grant-1",
		rules: opts.rules ?? [
			{
				...emptyRules(),
				allow: { tools: ["search"], resources: [], prompts: [] },
				requireApproval: ["create_issue"],
			},
		],
	};
	const memory = memoryApprovals();
	let refuseAdmission = false,
		consumeOnAdmit = false,
		afterAdmit: (() => void) | undefined;
	const runtime: Runtime = {
		connections: async () => [source],
		validateDestination: async () => {},
		capture: async (op) => {
			captured.push(op);
			return async () => {};
		},
		admit: async (op) => {
			if (refuseAdmission && op.method === "tools/call")
				throw new Error("quota");
			admitted.push(op);
			if (consumeOnAdmit && op.approval) {
				const r = memory.rows.find((e) => e.id === op.approval?.id);
				if (
					r?.status !== "claimed" ||
					r.operationId !== op.approval.operationId
				)
					throw new Error("Approval claim lost");
				r.status = "consumed";
			}
			afterAdmit?.();
		},
		record: async (operation, outcome) => {
			recorded.push({ operation, outcome });
		},
		...(opts.approvals === false ? {} : { approvals: memory.approvals }),
		fetch: async (input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}"));
			if (body.method === "tools/call") {
				wire.push(body.params);
				if (opts.continuation && !body.params.requestState)
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { resultType: "input_required", requestState: "opaque" },
					});
			}
			if (!opts.modern && body.method === "server/discover")
				return new Response(null, { status: 404 });
			return handler.fetch(new Request(input, init));
		},
	};
	return {
		source,
		runtime,
		memory,
		calls,
		wire,
		admitted,
		recorded,
		captured,
		refuse: (v: boolean) => {
			refuseAdmission = v;
		},
		consumeOnAdmit: () => {
			consumeOnAdmit = true;
		},
		afterAdmit: (fn: () => void) => {
			afterAdmit = fn;
		},
	};
}

const call = (
	f: ReturnType<typeof fixture>,
	args: Record<string, unknown> = { title: "Bug" },
	name = "create_issue",
) =>
	invoke(f.runtime, f.source, "tools/call", name, (c) =>
		c.callTool({ name, arguments: args }),
	);

describe("tool decisions and canonical binding", () => {
	const base = emptyRules();
	it("orders block > approval > allow and canonically binds account, rules and args", () => {
		expect(
			toolDecision(
				[
					{ ...base, requireApproval: ["x"] },
					{ ...base, block: { ...base.block, tools: ["x"] } },
				],
				"x",
			),
		).toBe("deny");
		expect(
			toolDecision(
				[
					{ ...base, allow: { ...base.allow, tools: ["x"] } },
					{ ...base, requireApproval: ["x"] },
				],
				"x",
			),
		).toBe("approval");
		expect(
			toolDecision([{ ...base, full: true, requireApproval: ["x"] }], "x"),
		).toBe("approval");
		expect(toolDecision([{ ...base, full: true }], "x")).toBe("allow");

		const f = fixture();
		const one = approvalRequest(f.source, {
			name: "create_issue",
			arguments: { b: 1, a: { d: [1, 2], c: null } },
		});
		expect(
			approvalRequest(f.source, {
				name: "create_issue",
				arguments: { a: { c: null, d: [1, 2] }, b: 1 },
			}).binding,
		).toBe(one.binding);
		expect(
			approvalRequest(f.source, { name: "create_issue", arguments: { b: 2 } })
				.binding,
		).not.toBe(one.binding);
		expect(
			approvalRequest(
				{ ...f.source, identityKey: "grant-2" },
				{
					name: "create_issue",
					arguments: { b: 1, a: { d: [1, 2], c: null } },
				},
			).binding,
		).not.toBe(one.binding);

		expect(() => canonicalJson({ text: "x".repeat(70_000) })).toThrow(
			/too large/,
		);
		let nested: unknown = 1;
		for (let i = 0; i < 40; i++) nested = [nested];
		expect(() => canonicalJson(nested)).toThrow(/nested/);
		expect(() => canonicalJson({ value: Number.NaN })).toThrow(/JSON/);
	});
});

describe.each([false, true])("approval gate (modern=%s)", (modern) => {
	it("gates pending calls, forwards approved retries once, rejects arg drift and releases on admission failure", async () => {
		const f = fixture({ modern });
		const err = await call(f).catch((r) => r);
		expect(err).toBeInstanceOf(ApprovalRequiredError);
		expect(f.calls).toEqual([]);
		expect(f.captured).toEqual([]);
		expect(f.recorded.map((e) => e.outcome)).toEqual(["approval_required"]);

		f.memory.approve();
		await expect(call(f, { title: "Other" })).rejects.toBeInstanceOf(
			ApprovalRequiredError,
		);
		f.refuse(true);
		await expect(call(f)).rejects.toThrow();
		expect(f.memory.events).toEqual(["claim", "release"]);
		f.refuse(false);

		const res = await call(f, { title: "Bug" });
		expect(res.content).toEqual([{ type: "text", text: "private result" }]);
		expect(f.memory.rows[0].status).toBe("consumed");
		await expect(call(f)).rejects.toBeInstanceOf(ApprovalRequiredError);
		expect(f.calls).toHaveLength(1);

		// Immediately-allowed tool bypasses approval; missing store fails closed
		await call(f, { query: "x" }, "search");
		expect(f.calls).toHaveLength(2);
		await expect(call(fixture({ modern, approvals: false }))).rejects.toThrow(
			/access denied/,
		);
	});

	it("guards wire bypasses, metadata, claim loss, admission-time consume and dashboard testTool", async () => {
		const f = fixture({ modern });
		await expect(
			invoke(f.runtime, f.source, "tools/call", "create_issue", (c) =>
				c.callTool({
					name: "create_issue",
					arguments: { title: "Bug" },
					_meta: { "vendor/x": "1" },
				}),
			),
		).rejects.toThrow(/metadata/);

		const client = await openUpstream(
			f.runtime,
			f.source,
			"tools/call",
			"create_issue",
		);
		try {
			await expect(
				defined(client.transport).send({
					jsonrpc: "2.0",
					id: 99,
					method: "tools/call",
					params: { name: "create_issue", arguments: {} },
				}),
			).rejects.toThrow(/must go through approval/);
		} finally {
			await client.close();
		}

		// Claim lost before dispatch
		await call(f).catch(() => {});
		f.memory.approve();
		f.afterAdmit(() => {
			for (const r of f.memory.rows) r.status = "invalidated";
		});
		await expect(call(f)).rejects.toThrow(/claim lost/);
		expect(f.calls).toEqual([]);

		// Admission-time consume & testAgentTool
		const f2 = fixture({ modern });
		f2.consumeOnAdmit();
		const pending = await testAgentTool(f2.runtime, f2.source, "create_issue", {
			title: "Bug",
		});
		expect(pending).toMatchObject({
			isError: true,
			approval: { id: "request-1", status: "pending" },
		});
		f2.memory.approve();
		expect(
			(
				await testAgentTool(f2.runtime, f2.source, "create_issue", {
					title: "Bug",
				})
			).isError,
		).toBe(false);
		expect(f2.calls).toHaveLength(1);
	});
});

it("fails closed on unreviewed continuation and gates through handleMcp", async () => {
	const cont = fixture({ modern: true, continuation: true });
	await call(cont).catch(() => {});
	cont.memory.approve();
	await expect(call(cont)).rejects.toThrow();
	expect(cont.wire).toHaveLength(1);
	expect(cont.memory.rows[0].status).toBe("consumed");

	const f = fixture({
		rules: [{ ...emptyRules(), requireApproval: ["create_issue"] }],
	});
	const agent = await connectGatewayClient(f.runtime);
	try {
		const name = alias(f.source.id, "create_issue");
		expect((await agent.listTools()).tools.map((t) => t.name)).toContain(name);
		const pending = await agent.callTool({
			name,
			arguments: { title: "Bug" },
			_meta: { "client/trace": "x" },
		});
		expect(pending.isError).toBe(true);
		expect(pending._meta?.["toolstile/approval"]).toMatchObject({
			id: "request-1",
			status: "pending",
		});
		f.memory.approve();
		const ran = await agent.callTool({
			name,
			arguments: { title: "Bug" },
			_meta: { "client/trace": "y" },
		});
		expect(ran.isError).toBeFalsy();
		expect(JSON.stringify(f.wire)).not.toContain("client/trace");
	} finally {
		await agent.close();
	}
});
