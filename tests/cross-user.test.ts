import { randomUUID } from "node:crypto";
import type {
	AllAgentGrantClient,
	ApprovalClient,
	ManagementClient,
} from "@toolstile/api/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emptyRules } from "../packages/gateway/src/index";
import { apiClient, signUpInvited } from "./helpers";

type Refusable = (input: unknown) => Promise<unknown>;
type InstanceClient = ManagementClient &
	AllAgentGrantClient &
	ApprovalClient &
	Record<
		"saveSetup" | "verifySetup" | "suspendUser" | "operatorDeleteUser",
		Refusable
	>;

describe.skipIf(!process.env.TEST_BASE_URL)(
	"every ID-taking procedure refuses another user's records",
	() => {
		const base = process.env.TEST_BASE_URL ?? "";
		let runtime: typeof import("../apps/web/src/server/runtime");

		async function signIn() {
			const { response, cookie, email } = await signUpInvited(
				runtime.pool,
				base,
				{ name: "Isolation user" },
			);
			expect(response.status).toBe(200);
			const {
				rows: [user],
			} = await runtime.pool.query('select id from "user" where email=$1', [
				email,
			]);
			return {
				id: user.id as string,
				client: apiClient(base, cookie) as unknown as InstanceClient,
			};
		}

		async function resources(api: InstanceClient, label: string) {
			const conn = await api.addConnection({
				label: `${label} conn`,
				url: "http://127.0.0.1:9/mcp",
				transport: "http",
				authentication: "headers",
				headers: {},
			});
			const dev = await api.addDevice({ label: `${label} dev` });
			const ag = await api.addAgent({
				label: `${label} ag`,
				deviceId: dev.id,
				expiresInDays: 90,
			});
			const rules = { ...emptyRules(), full: true };
			await api.saveGrant({
				from: { agentId: ag.id, connectionId: conn.id, version: null },
				rules,
			});
			return { connection: conn.id, device: dev.id, agent: ag.id, rules };
		}

		let owner: Awaited<ReturnType<typeof signIn>>,
			intruder: Awaited<ReturnType<typeof signIn>>;
		let mine: Awaited<ReturnType<typeof resources>>,
			theirs: Awaited<ReturnType<typeof resources>>;
		const ids = { access: "", debug: "", payload: "", approval: "" };

		beforeAll(async () => {
			runtime = await import("../apps/web/src/server/runtime");
			owner = await signIn();
			intruder = await signIn();
			mine = await resources(owner.client, "Owner");
			theirs = await resources(intruder.client, "Intruder");
			// The version the owner's own save would need, so only ownership can refuse the call.
			ids.access = (await owner.client.snapshot()).grants[0].version;
			await owner.client.saveAllAgentGrant({
				from: { connectionId: mine.connection, version: null },
				rules: mine.rules,
			});
			ids.debug = (
				await owner.client.startDebug({
					agentIds: [mine.agent],
					connectionIds: [mine.connection],
				})
			).id;
			ids.payload = randomUUID();
			await runtime.pool.query(
				`insert into debug_payloads(id,"scopeId","sessionId","agentId","connectionId","encryptedPayload","expiresAt") values($1,$2,$3,$4,$5,'fixture',now()+interval '1 hour')`,
				[ids.payload, owner.id, ids.debug, mine.agent, mine.connection],
			);
			ids.approval = randomUUID();
			await runtime.pool.query(
				`insert into tool_approvals(id,"scopeId","requesterId","agentId","connectionId","connectionLabel","agentLabel",tool,fingerprint,"expiresAt") values($1,$2,$2,$3,$4,'Owner conn','Owner ag','echo',$5,now()+interval '1 hour')`,
				[ids.approval, owner.id, mine.agent, mine.connection, randomUUID()],
			);
		});
		afterAll(async () => {
			await runtime?.pool.end();
		});

		const cases: [string, (api: InstanceClient) => Promise<unknown>][] = [
			[
				"saveGrant",
				(a) =>
					a.saveGrant({
						from: {
							agentId: mine.agent,
							connectionId: mine.connection,
							version: ids.access,
						},
						rules: mine.rules,
					}),
			],
			[
				"saveGrant own agent",
				(a) =>
					a.saveGrant({
						from: {
							agentId: theirs.agent,
							connectionId: mine.connection,
							version: null,
						},
						rules: mine.rules,
					}),
			],
			[
				"saveGrant own conn",
				(a) =>
					a.saveGrant({
						from: {
							agentId: mine.agent,
							connectionId: theirs.connection,
							version: null,
						},
						rules: mine.rules,
					}),
			],
			[
				"saveAllAgentGrant",
				(a) =>
					a.saveAllAgentGrant({
						from: { connectionId: mine.connection, version: null },
						rules: mine.rules,
					}),
			],
			["verify", (a) => a.verify({ id: mine.connection })],
			[
				"startConnectionOAuth",
				(a) => a.startConnectionOAuth({ id: mine.connection }),
			],
			[
				"agentCatalog",
				(a) =>
					a.agentCatalog({
						agentId: mine.agent,
						connectionId: mine.connection,
					}),
			],
			[
				"testTool",
				(a) =>
					a.testTool({
						agentId: mine.agent,
						connectionId: mine.connection,
						name: "echo",
						arguments: {},
					}),
			],
			[
				"addAgent",
				(a) =>
					a.addAgent({
						label: "Stolen",
						deviceId: mine.device,
						expiresInDays: 90,
					}),
			],
			[
				"renameDevice",
				(a) => a.renameDevice({ id: mine.device, label: "Stolen" }),
			],
			[
				"renameAgent",
				(a) => a.renameAgent({ id: mine.agent, label: "Stolen" }),
			],
			["revokeAgent", (a) => a.revokeAgent({ id: mine.agent })],
			["revokeDevice", (a) => a.revokeDevice({ id: mine.device })],
			["removeConnection", (a) => a.removeConnection({ id: mine.connection })],
			[
				"startDebug",
				(a) =>
					a.startDebug({
						agentIds: [mine.agent],
						connectionIds: [mine.connection],
					}),
			],
			["extendDebug", (a) => a.extendDebug({ id: ids.debug })],
			["stopDebug", (a) => a.stopDebug({ id: ids.debug })],
			["debugPayload", (a) => a.debugPayload({ id: ids.payload })],
			["approvalDetail", (a) => a.approvalDetail({ id: ids.approval })],
			[
				"decideApproval",
				(a) => a.decideApproval({ id: ids.approval, decision: "approve" }),
			],
			[
				"saveSetup",
				(a) =>
					a.saveSetup({
						connectionId: mine.connection,
						agentId: mine.agent,
						client: "claude-code",
						step: "access",
						action: "save",
					}),
			],
			[
				"verifySetup",
				(a) =>
					a.verifySetup({ connectionId: mine.connection, agentId: mine.agent }),
			],
			["suspendUser", (a) => a.suspendUser({ id: owner.id, suspended: true })],
			[
				"operatorDeleteUser",
				(a) => a.operatorDeleteUser({ id: owner.id, confirmation: "DELETE" }),
			],
		];
		it.each(cases)("%s refuses another user's IDs", async (_, call) => {
			await expect(call(intruder.client)).rejects.toThrow();
		});

		it("isolates activity rows by owner & retention and leaves owner records unchanged", async () => {
			const prefix = `linked-${randomUUID()}-`,
				oldest = `${prefix}oldest`,
				expired = `${prefix}expired`;
			await runtime.pool.query(
				`insert into activity(id,"ownerId",agent,connection,method,target,outcome,"durationMs","createdAt") select $2 || i,$1,'Owner ag','Owner conn','tools/call','echo','forwarded',i,now() - i * interval '1 minute' from generate_series(1,100) i`,
				[owner.id, prefix],
			);
			await runtime.pool.query(
				`insert into activity(id,"ownerId",agent,connection,method,target,outcome,"durationMs","createdAt") values($1,$3,'Owner ag','Owner conn','tools/call','echo','forwarded',7,now()-interval '200 minutes'),($2,$3,'Owner ag','Owner conn','tools/call','echo','forwarded',7,now()-interval '400 days')`,
				[oldest, expired, owner.id],
			);
			expect(await owner.client.activityRequest({ id: oldest })).toMatchObject({
				id: oldest,
				target: "echo",
				durationMs: 7,
			});
			expect(await intruder.client.activityRequest({ id: oldest })).toBeNull();
			expect(await owner.client.activityRequest({ id: expired })).toBeNull();

			const snap = await owner.client.snapshot();
			expect(snap.devices.find((d) => d.id === mine.device)).toMatchObject({
				label: "Owner dev",
				revoked: false,
			});
			expect(snap.agents.find((a) => a.id === mine.agent)).toMatchObject({
				label: "Owner ag",
				revoked: false,
			});
			expect(snap.connections.some((c) => c.id === mine.connection)).toBe(true);
			expect(
				(
					await runtime.pool.query(
						'select status,"decidedBy" from tool_approvals where id=$1',
						[ids.approval],
					)
				).rows,
			).toEqual([{ status: "pending", decidedBy: null }]);
			expect(JSON.stringify(await intruder.client.snapshot())).not.toContain(
				mine.connection,
			);
		});
	},
);
