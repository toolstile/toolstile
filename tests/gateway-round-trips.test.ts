import { randomUUID } from "node:crypto";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
	createMcpHandler,
	Server,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "../packages/api/src/contract";
import {
	createMcpGateway,
	emptyRules,
	type Runtime,
} from "../packages/gateway/src/index";
import { createAccountTestDatabase, serveFixture } from "./helpers";

type Revision = "2025-11-25" | "2026-07-28";
const revisions: Revision[] = ["2025-11-25", "2026-07-28"];
const hooks = [
	"authenticate",
	"connections",
	"connection",
	"check",
	"admit",
	"record",
] as const;
type Counts = Record<(typeof hooks)[number] | "upstream" | "sql", number>;

/** An upstream server that speaks one revision; the earlier one keeps a session per client. */
async function upstreamServer(
	revision: Revision,
	on: { request(): unknown; call(): unknown },
) {
	const build = () => {
		const server = new Server(
			{ name: "counted", version: "1" },
			{ capabilities: { tools: {} } },
		);
		server.setRequestHandler("tools/list", async () => ({
			tools: [{ name: "echo", inputSchema: { type: "object" as const } }],
		}));
		server.setRequestHandler("tools/call", async () => {
			await on.call();
			return { content: [{ type: "text" as const, text: "done" }] };
		});
		return server;
	};
	const modern = createMcpHandler(build, { legacy: "reject" });
	const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
	const http = await serveFixture(async (input) => {
		await on.request();
		const request = input as Request;
		if (revision === "2026-07-28") return modern.fetch(request);
		const id = request.headers.get("mcp-session-id");
		const known = id ? sessions.get(id) : undefined;
		if (known) return known.handleRequest(request);
		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: randomUUID,
			onsessioninitialized: (created) => {
				sessions.set(created, transport);
			},
		});
		await build().connect(transport);
		return transport.handleRequest(request);
	});
	return {
		url: http.url,
		close: async () => {
			for (const transport of sessions.values()) await transport.close();
			await http.close();
		},
	};
}

const full = { ...emptyRules(), full: true };

describe.skipIf(!process.env.TEST_BASE_URL)("an agent's requests", () => {
	const none = {
		upstream: 0,
		authenticate: 0,
		connections: 0,
		connection: 0,
		check: 0,
		admit: 0,
		record: 0,
		sql: 0,
	};
	let counts: Counts = { ...none };
	/** Tool calls that reached an upstream server. */
	let calls = 0;
	/** Runs once, at the chosen moment of the next request. */
	let at: { moment: Moment; change(): Promise<unknown> } | undefined;
	type Moment = "handshake" | "admitted" | "running";
	const reach = async (moment: Moment) => {
		if (at?.moment !== moment) return;
		const { change } = at;
		at = undefined;
		await change();
	};
	const counted = (runtime: Runtime): Runtime => {
		const wrapped = { ...runtime } as Record<string, unknown>;
		for (const hook of hooks) {
			const original = runtime[hook] as (...args: unknown[]) => unknown;
			wrapped[hook] = async (...args: unknown[]) => {
				counts[hook]++;
				const result = await original.apply(runtime, args);
				if (hook === "admit") await reach("admitted");
				return result;
			};
		}
		return wrapped as unknown as Runtime;
	};
	const uid = randomUUID();
	const actor: Actor = { userId: uid, scopeId: uid, sessionId: randomUUID() };
	let storage: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	let runtime: typeof import("../apps/web/src/server/runtime");
	const servers = new Map<
		Revision,
		Awaited<ReturnType<typeof upstreamServer>>
	>();

	beforeAll(async () => {
		storage = await createAccountTestDatabase();
		vi.stubEnv("DATABASE_URL", storage.url);
		vi.stubEnv("TOOLSTILE_TELEMETRY_URL", "");
		runtime = await import("../apps/web/src/server/runtime");
		const gateway = createMcpGateway();
		runtime.instanceRuntime({
			gateway: {
				handle: (request, current) => gateway.handle(request, counted(current)),
				// Access changes arrive as they do from another server process: only the
				// database knows about them.
				revoke: async () => {},
				close: () => gateway.close(),
				size: 0,
				pendingContinuations: 0,
				subscriptionStreams: 0,
			},
		});
		const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
		vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
			this: pg.Client,
			...args: unknown[]
		) {
			const [statement] = args as [string | { text: string }];
			const text = typeof statement === "string" ? statement : statement.text;
			// The network settings are read every few seconds, whatever agents do.
			if (!text.includes("instance_settings")) counts.sql++;
			return query.apply(this, args) as never;
		});
		for (const revision of revisions)
			servers.set(
				revision,
				await upstreamServer(revision, {
					request: async () => {
						counts.upstream++;
						await reach("handshake");
					},
					call: async () => {
						calls++;
						await reach("running");
					},
				}),
			);
		await runtime.pool.query(
			"insert into \"user\"(id,name,email) values($1,'Counted user',$2)",
			[uid, `${uid}@test.invalid`],
		);
		await runtime.pool.query(
			'insert into profiles("userId") values($1) on conflict do nothing',
			[uid],
		);
		await runtime.pool.query(
			'insert into session(id,token,"userId","expiresAt") values($1,$2,$3,$4)',
			[actor.sessionId, randomUUID(), uid, new Date(Date.now() + 3_600_000)],
		);
	});
	afterAll(async () => {
		vi.restoreAllMocks();
		await runtime?.pool.end();
		for (const server of servers.values()) await server.close();
		await storage?.close();
		vi.unstubAllEnvs();
	});

	/** An agent speaking `revision` with its own `size` connections to servers that do too. */
	async function agent(revision: Revision, size = 1) {
		const { id: deviceId } = await runtime.services.addDevice(actor, "Device");
		const { id, token } = await runtime.services.addAgent(actor, {
			deviceId,
			label: "Agent",
			expiresInDays: null,
		});
		let label = "",
			connectionId = "";
		for (let index = 0; index < size; index++) {
			label = `srv${randomUUID().slice(0, 8)}`;
			({ id: connectionId } = await runtime.services.addConnection(actor, {
				label,
				url: servers.get(revision)?.url ?? "",
				transport: "http",
				authentication: "headers",
				headers: {},
			}));
			await runtime.services.saveGrant(actor, {
				from: { agentId: id, connectionId, version: null },
				rules: full,
			});
		}
		const client = new Client(
			{ name: "counted", version: "1" },
			revision === "2026-07-28"
				? { versionNegotiation: { mode: { pin: revision } } }
				: {},
		);
		await client.connect(
			new StreamableHTTPClientTransport(new URL("http://gateway.test/mcp"), {
				requestInit: { headers: { Authorization: `Bearer ${token}` } },
				fetch: (input, init) => runtime.gateway(new Request(input, init)),
			}),
		);
		return {
			id,
			deviceId,
			connectionId,
			client,
			call: () => client.callTool({ name: `${label}__echo`, arguments: {} }),
		};
	}
	type Agent = Awaited<ReturnType<typeof agent>>;
	async function cost(work: () => Promise<unknown>) {
		counts = { ...none };
		await work();
		return counts;
	}

	// One read of the database per check: a change that adds a check adds a statement here.
	it.each([
		{
			revision: "2025-11-25",
			size: 1,
			first: 6,
			list: { upstream: 5, connection: 3, check: 1, admit: 1, sql: 13 },
			call: { upstream: 5, connection: 4, check: 2, admit: 1, sql: 16 },
		},
		{
			revision: "2025-11-25",
			size: 10,
			first: 60,
			list: { upstream: 50, connection: 30, check: 10, admit: 10, sql: 67 },
			call: { upstream: 5, connection: 4, check: 2, admit: 1, sql: 16 },
		},
		{
			revision: "2026-07-28",
			size: 1,
			first: 2,
			list: { upstream: 1, connection: 3, check: 1, admit: 1, sql: 13 },
			call: { upstream: 1, connection: 5, check: 3, admit: 1, sql: 18 },
		},
		{
			revision: "2026-07-28",
			size: 10,
			first: 20,
			list: { upstream: 10, connection: 30, check: 10, admit: 10, sql: 67 },
			call: { upstream: 1, connection: 5, check: 3, admit: 1, sql: 18 },
		},
	] as const)(
		"cost no more than they need on $revision with $size connections",
		async ({ revision, size, first, list, call }) => {
			const { client, call: echo } = await agent(revision, size);
			const once = { authenticate: 2, connections: 1 };
			try {
				// The first request also asks each server which revision it speaks.
				expect((await cost(() => client.listTools())).upstream).toBe(first);
				let tools: string[] = [];
				expect(
					await cost(async () => {
						tools = (await client.listTools()).tools.map(({ name }) => name);
					}),
				).toEqual({ ...once, ...list, record: list.admit });
				expect(tools.filter((name) => name.endsWith("__echo"))).toHaveLength(
					size,
				);
				expect(await cost(echo)).toEqual({ ...once, ...call, record: 1 });
			} finally {
				await client.close();
			}
		},
	);

	const setRules = (rules: object) => (target: Agent) =>
		runtime.pool.query('update grants set rules=$1 where "agentId"=$2', [
			JSON.stringify(rules),
			target.id,
		]);
	const block = { ...emptyRules().block, tools: ["echo"] };
	const allow = { ...emptyRules().allow, tools: ["other"] };
	const changes: Record<string, (target: Agent) => Promise<unknown>> = {
		"the agent is removed": ({ id }) => runtime.services.revokeAgent(actor, id),
		"the agent expires": ({ id }) =>
			runtime.pool.query(
				'update authorizations set "expiresAt"=$1 where "agentId"=$2',
				[new Date(Date.now() - 1000), id],
			),
		"its device is removed": ({ deviceId }) =>
			runtime.services.revokeDevice(actor, deviceId),
		"its owner is suspended": () =>
			runtime.pool.query(
				'update profiles set suspended=true where "userId"=$1',
				[uid],
			),
		"the connection is removed": ({ connectionId }) =>
			runtime.services.removeConnection(actor, connectionId),
		"the connection points elsewhere": ({ connectionId }) =>
			runtime.pool.query(
				"update connections set url=url||'?changed' where id=$1",
				[connectionId],
			),
		"its access is removed": ({ id }) =>
			runtime.pool.query('delete from grants where "agentId"=$1', [id]),
		"its access is narrowed": setRules({ ...emptyRules(), allow }),
		"the tool is blocked": setRules({ ...full, block }),
		"the tool needs approval": setRules({
			...emptyRules(),
			requireApproval: ["echo"],
		}),
	};
	describe.each(revisions)("on %s", (revision) => {
		it.each(Object.keys(changes))("stop as soon as %s", async (name) => {
			const change = changes[name];
			const refused = async (
				moment: "between calls" | Moment,
				reaches: number,
			) => {
				const target = await agent(revision);
				try {
					// The handshake is only complete on a server not asked before.
					if (moment !== "handshake") await target.call();
					calls = 0;
					if (moment === "between calls") await change(target);
					else at = { moment, change: () => change(target) };
					const answer = await target.call().then(
						(result) => result.content,
						(error: Error) => error.message,
					);
					expect(at, moment).toBeUndefined();
					expect(JSON.stringify(answer), moment).not.toContain("done");
					expect(calls, moment).toBe(reaches);
				} finally {
					at = undefined;
					await target.client.close().catch(() => {});
					await runtime.pool.query(
						'update profiles set suspended=false where "userId"=$1',
						[uid],
					);
				}
			};
			// Only the changed address is still a permitted call, now to the new address.
			if (name !== "the connection points elsewhere")
				await refused("between calls", 0);
			await refused("handshake", 0);
			// After the first checks and admission, right before the call is sent.
			await refused("admitted", 0);
			// The server has run the call; its answer is not returned.
			await refused("running", 1);
		});
	});
});
