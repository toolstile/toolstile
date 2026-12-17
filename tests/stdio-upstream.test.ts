import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	type ApprovalBegin,
	ApprovalRequiredError,
	agentToolCatalog,
	emptyRules,
	exposedName,
	inspect,
	invoke,
	LocalCommandError,
	type Operation,
	type Rules,
	type Runtime,
	type Upstream,
	UpstreamUnavailableError,
} from "../packages/gateway/src/index";
import { connectGatewayClient } from "./helpers";

const script = resolve("tests/fixtures/stdio-server.mjs");
const upstream = (
	rules: Rules[] = [{ ...emptyRules(), full: true }],
	env: Record<string, string> = {},
	args: string[] = [],
): Upstream => ({
	id: "22222222-2222-2222-2222-222222222222",
	label: "Files",
	namespace: "files",
	url: "",
	transport: "stdio",
	headers: {},
	command: { command: process.execPath, args: [script, ...args], env },
	rules,
});
const allow: NonNullable<Runtime["validateCommand"]> = async (_u, start) => {
	await start?.check();
	start?.spawn();
};
const runtime = (source: Upstream, extra: Partial<Runtime> = {}) => {
	const admitted: Operation[] = [],
		recorded: { operation: Operation; outcome: string }[] = [];
	const value: Runtime = {
		connections: async () => [source],
		admit: async (op) => {
			admitted.push(op);
		},
		record: async (operation, outcome) => {
			recorded.push({ operation, outcome });
		},
		validateDestination: async () => {
			throw new Error("A local command has no network destination");
		},
		validateCommand: allow,
		...extra,
	};
	return { runtime: value, admitted, recorded };
};
const text = (r: unknown) =>
	(r as { content: { text: string }[] }).content[0]?.text ?? "";

afterEach(() => vi.unstubAllEnvs());

it("lists/calls local stdio tools, enforces validateCommand, isolates env and handles startup failures", async () => {
	vi.stubEnv("TOOLSTILE_TEST_SERVER_SECRET", "server-only-value");
	const source = upstream(undefined, { FIXTURE_TOKEN: "configured-token" });
	const f = runtime(source);
	expect(
		(await agentToolCatalog(f.runtime, source)).map((t) => t.name),
	).toEqual(["echo", "environment", "hang", "create_issue"]);
	expect(
		text(
			await invoke(f.runtime, source, "tools/call", "echo", (c) =>
				c.callTool({ name: "echo", arguments: { text: "hi" } }),
			),
		),
	).toMatch(/^echo \d+: \{"text":"hi"\}$/);
	expect(f.admitted.map((o) => o.method)).toEqual(["tools/list", "tools/call"]);

	const env = JSON.parse(
		text(
			await invoke(f.runtime, source, "tools/call", "environment", (c) =>
				c.callTool({ name: "environment", arguments: {} }),
			),
		),
	) as Record<string, string>;
	expect(env.FIXTURE_TOKEN).toBe("configured-token");
	expect(env.TOOLSTILE_TEST_SERVER_SECRET).toBeUndefined();
	expect(env.ENCRYPTION_KEY).toBeUndefined();

	for (const extra of [
		{
			validateCommand: async () => {
				throw new Error("Local commands are turned off");
			},
		},
		{ validateCommand: undefined },
	]) {
		const refused = runtime(source, extra);
		await expect(
			invoke(refused.runtime, source, "tools/list", undefined, (c) =>
				c.listTools(),
			),
		).rejects.toThrow("Local commands are turned off");
		expect(refused.admitted).toEqual([]);
	}

	const failing = upstream(undefined, { FIXTURE_TOKEN: "x7q" }, ["--fail"]);
	const err = await inspect(runtime(failing).runtime, failing).catch((r) => r);
	expect(err).toBeInstanceOf(UpstreamUnavailableError);
	expect(err.message).toBe(
		"Couldn't start Files: the command exited before answering (exit code 3)",
	);
	expect(err.message).not.toContain("x7q");
	expect(err.cause).toBeInstanceOf(LocalCommandError);

	const missing = upstream();
	missing.command = {
		command: "toolstile-command-that-does-not-exist",
		args: [],
		env: {},
	};
	await expect(inspect(runtime(missing).runtime, missing)).rejects.toThrow(
		"Couldn't start Files: command not found",
	);
});

it("kills timed-out child processes cleanly", async () => {
	const dir = await mkdtemp(join(tmpdir(), "toolstile-stdio-"));
	try {
		const source = upstream(),
			f = runtime(source),
			pidFile = join(dir, "pid");
		await expect(
			invoke(f.runtime, source, "tools/call", "hang", (c) =>
				c.callTool(
					{ name: "hang", arguments: { text: pidFile } },
					{ timeout: 500 },
				),
			),
		).rejects.toThrow(/timed out/i);
		const pid = Number(await readFile(pidFile, "utf8"));
		expect(pid).toBeGreaterThan(0);
		expect(() => process.kill(pid, 0)).toThrow();
		expect(f.recorded.at(-1)).toMatchObject({
			operation: { method: "tools/call", target: "hang" },
			outcome: "upstream_error",
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 15_000);

it("gates approval-required local tools and refuses ungranted tools", async () => {
	const rows: { id: string; binding: string; status: string }[] = [],
		events: string[] = [];
	const store: NonNullable<Runtime["approvals"]> = {
		async begin(req): Promise<ApprovalBegin> {
			const row = rows.find(
				(e) =>
					e.binding === req.binding &&
					["pending", "approved", "claimed"].includes(e.status),
			);
			if (row?.status === "approved") {
				row.status = "claimed";
				return { kind: "permit", id: row.id };
			}
			if (row)
				return {
					kind: "pending",
					id: row.id,
					expiresAt: new Date(Date.now() + 60_000),
				};
			const id = `request-${rows.length + 1}`;
			rows.push({ id, binding: req.binding, status: "pending" });
			return { kind: "pending", id, expiresAt: new Date(Date.now() + 60_000) };
		},
		async release(id) {
			events.push(`release ${id}`);
		},
		async settle(id, _op, outcome) {
			events.push(`${outcome} ${id}`);
			const r = rows.find((e) => e.id === id);
			if (r) r.status = outcome;
		},
	};
	const source = upstream([
		{
			...emptyRules(),
			allow: { tools: ["echo"], resources: [], prompts: [] },
			requireApproval: ["create_issue"],
		},
	]);
	const f = runtime(source, { approvals: store });
	const agent = await connectGatewayClient(f.runtime);
	try {
		const name = exposedName(source, "create_issue");
		expect((await agent.listTools()).tools.map((t) => t.name).sort()).toEqual(
			[exposedName(source, "echo"), name].sort(),
		);
		const pending = await agent.callTool({ name, arguments: { title: "Bug" } });
		expect(pending.isError).toBe(true);
		expect(pending._meta?.["toolstile/approval"]).toMatchObject({
			id: "request-1",
			status: "pending",
		});
		expect(JSON.stringify(pending)).not.toContain("Bug");
		for (const r of rows) if (r.status === "pending") r.status = "approved";
		expect(
			text(await agent.callTool({ name, arguments: { title: "Bug" } })),
		).toMatch(/^create_issue \d+: \{"title":"Bug"\}$/);
		expect(events).toContain("consumed request-1");
		expect(
			(await agent.callTool({ name, arguments: { title: "Bug" } }))._meta?.[
				"toolstile/approval"
			],
		).toMatchObject({ id: "request-2" });
		await expect(
			invoke(f.runtime, source, "tools/call", "create_issue", (c) =>
				c.callTool({ name: "create_issue", arguments: { title: "Bug" } }),
			),
		).rejects.toBeInstanceOf(ApprovalRequiredError);
		expect(
			await agent
				.callTool({ name: exposedName(source, "environment"), arguments: {} })
				.then(
					(r) => r.isError,
					() => true,
				),
		).toBe(true);
	} finally {
		await agent.close();
	}
}, 30_000);
