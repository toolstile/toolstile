import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { digest, issueToken, secretBox } from "../packages/auth/src/index";
import { migrateDatabase, openDatabase } from "../packages/database/src/index";
import { emptyRules } from "../packages/gateway/src/index";

// Local commands run only in local mode, so this suite always uses embedded storage: the
// real server runtime, approval store and child processes, without a fake in between.
const origin = "http://localhost:4311";
const key = "d".repeat(64),
	box = secretBox(key);
const script = resolve("tests/fixtures/stdio-server.mjs");
let directory = "";
let backend: typeof import("../apps/web/src/server/runtime");

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "toolstile-command-approvals-"));
	await symlink(process.execPath, join(directory, "another-program"));
	const url = `pglite:${join(directory, "database")}`;
	const database = openDatabase(url);
	try {
		await migrateDatabase(database.db, {
			migrationsFolder: "apps/web/postgres-migrations",
		});
	} finally {
		await database.pool.end();
	}
	vi.stubEnv("DATABASE_URL", url);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "command-approval-secret-".repeat(3));
	vi.stubEnv("ENCRYPTION_KEY", key);
	vi.stubEnv("TOOLSTILE_STDIO", "on");
	vi.stubEnv("TOOLSTILE_TELEMETRY_URL", "");
	backend = await import("../apps/web/src/server/runtime");
}, 60_000);
afterAll(async () => {
	await backend?.instanceRuntime().close();
	await rm(directory, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

/** An operator's agent with one local command, whose `create_issue` needs approval. */
async function fixture() {
	const owner = randomUUID(),
		device = randomUUID(),
		agent = randomUUID(),
		connection = randomUUID(),
		token = issueToken();
	const { pool } = backend;
	await pool.query('insert into "user"(id,name,email) values($1,$1,$2)', [
		owner,
		`${owner}@test.invalid`,
	]);
	await pool.query('insert into profiles("userId",operator) values($1,true)', [
		owner,
	]);
	await pool.query(
		'insert into session(id,token,"userId","expiresAt") values($1,$2,$3,now()+interval \'1 hour\')',
		[`session-${owner}`, randomUUID(), owner],
	);
	await pool.query(
		"insert into devices(id,\"ownerId\",label) values($1,$2,'Laptop')",
		[device, owner],
	);
	await pool.query(
		'insert into agents(id,"ownerId","deviceId",label) values($1,$2,$3,\'Agent\')',
		[agent, owner, device],
	);
	await pool.query(
		'insert into authorizations(id,"agentId","tokenHash") values($1,$2,$3)',
		[randomUUID(), agent, digest(token)],
	);
	await pool.query(
		`insert into connections(id,"ownerId",label,url,transport,"encryptedHeaders") values($1,$2,'Files','','stdio',$3)`,
		[connection, owner, box.encrypt({})],
	);
	await pool.query(
		'insert into local_commands("connectionId",command,args,"encryptedEnv") values($1,$2,$3,$4)',
		[
			connection,
			process.execPath,
			JSON.stringify([script]),
			box.encrypt({ FIXTURE_TOKEN: "first" }),
		],
	);
	await pool.query(
		'insert into grants(id,"agentId","connectionId",rules) values($1,$2,$3,$4)',
		[
			randomUUID(),
			agent,
			connection,
			JSON.stringify({ ...emptyRules(), requireApproval: ["create_issue"] }),
		],
	);
	const actor = {
		userId: owner,
		scopeId: owner,
		sessionId: `session-${owner}`,
	};
	/** One `create_issue` call from the agent, over the MCP endpoint. */
	async function call() {
		const client = new Client({ name: "agent", version: "1" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
				requestInit: { headers: { Authorization: `Bearer ${token}` } },
				fetch: (input, init) => backend.gateway(new Request(input, init)),
			}),
		);
		try {
			const result = await client.callTool({
				name: "files__create_issue",
				arguments: { title: "Bug" },
			});
			return {
				text: (result.content as { text?: string }[])[0]?.text,
				approval: result._meta?.["toolstile/approval"] as
					| { id: string; status: string }
					| undefined,
			};
		} finally {
			await client.close();
		}
	}
	return {
		connection,
		call,
		detail: (id: string) => backend.services.approvalDetail(actor, id),
		approve: (id: string) =>
			backend.services.decideApproval(actor, { id, decision: "approve" }),
		status: async (id: string) =>
			(await pool.query("select status from tool_approvals where id=$1", [id]))
				.rows[0]?.status,
	};
}
const ran = /^create_issue \d+: \{"title":"Bug"\}$/;

it("requests, reviews and approves a local command's tool, then runs it once", async () => {
	const f = await fixture();
	const requested = await f.call();
	expect(requested.approval).toMatchObject({ status: "pending" });
	const id = requested.approval?.id ?? "";
	const detail = await f.detail(id);
	expect(detail).toMatchObject({
		canDecide: true,
		status: "pending",
		parameters: { name: "create_issue", arguments: { title: "Bug" } },
	});
	// A local command has no network destination to show.
	expect(detail).not.toHaveProperty("destination");
	await f.approve(id);

	const approved = await f.call();
	expect(approved.approval).toBeUndefined();
	expect(approved.text).toMatch(ran);
	expect(await f.status(id)).toBe("consumed");

	const again = await f.call();
	expect(again.approval).toMatchObject({ status: "pending" });
	expect(again.approval?.id).not.toBe(id);
}, 60_000);

const changes: [string, string, () => unknown][] = [
	["program", "command", () => join(directory, "another-program")],
	["arguments", "args", () => JSON.stringify([script, "--verbose"])],
	[
		"environment names",
		'"encryptedEnv"',
		() => box.encrypt({ OTHER_TOKEN: "first" }),
	],
];
it.each(changes)(
	"refuses an approval as changed when the command's %s change",
	async (_what, column, value) => {
		const f = await fixture();
		const change = (next: unknown) =>
			backend.pool.query(
				`update local_commands set ${column}=$2 where "connectionId"=$1`,
				[f.connection, next],
			);
		const {
			rows: [before],
		} = await backend.pool.query(
			`select ${column} as value from local_commands where "connectionId"=$1`,
			[f.connection],
		);
		const original =
			typeof before.value === "string"
				? before.value
				: JSON.stringify(before.value);

		// Changed while it waits for a decision.
		const waiting = (await f.call()).approval?.id ?? "";
		await change(value());
		await expect(f.approve(waiting)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(await f.status(waiting)).toBe("invalidated");

		// Changed after the decision: the approval does not carry over.
		await change(original);
		const decided = (await f.call()).approval?.id ?? "";
		await f.approve(decided);
		await change(value());
		const retried = await f.call();
		expect(retried.text).not.toMatch(ran);
		expect(retried.approval?.id).not.toBe(decided);
	},
	60_000,
);
