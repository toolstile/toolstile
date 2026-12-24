import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
	CLIENT_CAPABILITIES_META_KEY,
	CLIENT_INFO_META_KEY,
	PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
	alias,
	createMcpGateway,
	emptyRules,
	type Operation,
	operationCapability,
	permitted,
	type Runtime,
	resourceAlias,
} from "../packages/gateway/src/index";
import { modernFixture, sessionFixture } from "./helpers";

const caps = { roots: {}, sampling: {}, elicitation: { form: {} } };
let setups = 0;
function setup(
	modern = true,
	options: Parameters<typeof createMcpGateway>[0] = {},
) {
	const fixture = modern ? modernFixture() : sessionFixture();
	const rules = emptyRules();
	rules.full = true;
	let active = true,
		// Each fixture is another server, not one that changed its protocol revision.
		identity = `fixture ${++setups}`;
	const operations: Operation[] = [];
	const runtime: Runtime = {
		sessionKey: "owner:agent",
		authenticate: async () => {
			if (!active) throw new Error("revoked");
		},
		connections: async () => [
			{
				id: "a",
				identityKey: identity,
				label: "Private source",
				url: "https://fixture/mcp",
				transport: "http",
				headers: {},
				rules: [rules],
			},
		],
		admit: async (op) => {
			const kind = operationCapability(op);
			if (
				!active ||
				!kind ||
				(op.target && !permitted([rules], kind, op.target))
			)
				throw new Error("denied");
			if (!op.maintenance) operations.push(op);
		},
		record: async () => {},
		validateDestination: async () => {},
		fetch: fixture.request,
	};
	const gateway = createMcpGateway(options);
	return {
		fixture,
		gateway,
		runtime,
		rules,
		operations,
		changeIdentity: () => {
			identity = "two";
		},
		revoke: () => {
			active = false;
		},
		async close() {
			await gateway.close();
			if ("close" in fixture) await fixture.close();
		},
	};
}

async function agent(
	s: ReturnType<typeof setup>,
	modern: boolean,
	key = "owner:agent",
) {
	const client = new Client(
		{ name: key, version: "1" },
		{
			versionNegotiation: { mode: modern ? { pin: "2026-07-28" } : "legacy" },
			capabilities: caps,
		},
	);
	client.setRequestHandler("roots/list", async () => ({
		roots: [{ uri: `file:///${key}` }],
	}));
	client.setRequestHandler("sampling/createMessage", async () => ({
		role: "assistant",
		model: "local",
		content: { type: "text", text: key },
	}));
	client.setRequestHandler("elicitation/create", async () => ({
		action: "decline",
	}));
	await client.connect(
		new StreamableHTTPClientTransport(new URL("https://gateway/mcp"), {
			fetch: (input, init) =>
				s.gateway.handle(new Request(input, init), {
					...s.runtime,
					sessionKey: key,
				}),
		}),
	);
	return client;
}

let rpcId = 0;
async function raw(
	s: ReturnType<typeof setup>,
	params: Record<string, unknown>,
	overrides: Partial<Runtime> = {},
	method = "tools/call",
	signal?: AbortSignal,
) {
	const res = await s.gateway.handle(
		new Request("https://gateway/mcp", {
			method: "POST",
			signal,
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": method,
				...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: ++rpcId,
				method,
				params: {
					...params,
					_meta: {
						[PROTOCOL_VERSION_META_KEY]: "2026-07-28",
						[CLIENT_CAPABILITIES_META_KEY]: caps,
						[CLIENT_INFO_META_KEY]: { name: "test", version: "1" },
					},
				},
			}),
		}),
		{ ...s.runtime, ...overrides },
	);
	const body = await res.text();
	return signal?.aborted && !body ? { cancelled: true } : JSON.parse(body);
}

describe("cross-revision MCP input forwarding", () => {
	it.each([
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	])(
		"bridges downstream modern=%s to upstream modern=%s",
		async (downstream, upstream) => {
			const s = setup(upstream),
				client = await agent(s, downstream);
			try {
				const progress: number[] = [];
				const res = await client.callTool(
					{ name: alias("a", "interactive"), arguments: {} },
					{ onprogress: (e) => progress.push(e.progress) },
				);
				expect(res.isError).not.toBe(true);
				expect(JSON.stringify(res)).toContain("decline");
				expect(s.gateway.pendingContinuations).toBe(0);
				expect(progress).toContain(1);
				if ("starts" in s.fixture) expect(s.fixture.starts()).toBe(1);
			} finally {
				await client.close();
				await s.close();
			}
		},
	);

	it("isolates concurrent prompt/resource continuations and binds/consumes tickets atomically", async () => {
		const s = setup(),
			a = await agent(s, true, "alice"),
			b = await agent(s, true, "bob");
		try {
			const [prompt, resource] = await Promise.all([
				a.getPrompt({ name: alias("a", "interactive") }),
				b.readResource({ uri: resourceAlias("a", "docs://one") }),
			]);
			expect(JSON.stringify(prompt)).toContain("file:///alice");
			expect(JSON.stringify(resource)).toContain("file:///bob");

			const params = {
				name: alias("a", "interactive"),
				arguments: { message: "one" },
			};
			const first = (await raw(s, params)).result;
			const key = Object.keys(first.inputRequests)[0];
			const followup = {
				...params,
				requestState: first.requestState,
				inputResponses: { [key]: { roots: [{ uri: "file:///safe" }] } },
			};
			for (const [p, r, m] of [
				[followup, { sessionKey: "other" }, "tools/call"],
				[{ ...followup, arguments: { message: "other" } }, {}, "tools/call"],
				[followup, {}, "prompts/get"],
				[
					{ ...followup, requestState: `${first.requestState}x` },
					{},
					"tools/call",
				],
			] as const)
				expect((await raw(s, p, r, m)).error.code).toBe(-32602);

			// Concurrent race consumes ticket once
			const race = await Promise.all([raw(s, followup), raw(s, followup)]);
			expect(race.filter((r) => r.error?.code === -32602)).toHaveLength(1);
			expect(
				race.filter((r) => r.result?.resultType === "input_required"),
			).toHaveLength(1);
		} finally {
			await a.close();
			await b.close();
			await s.close();
		}
	});

	it("withholds answers on block/account/revoke, rejects malformed answers, bounds capacity and rejects incapable clients", async () => {
		for (const change of ["block", "account", "revoke"] as const) {
			const s = setup();
			try {
				const params = { name: alias("a", "interactive"), arguments: {} };
				const first = (await raw(s, params)).result;
				const key = Object.keys(first.inputRequests)[0];
				if (change === "block") s.rules.block.tools.push("interactive");
				else if (change === "account") s.changeIdentity();
				else await s.gateway.revoke("owner:agent");
				expect(
					(
						await raw(s, {
							...params,
							requestState: first.requestState,
							inputResponses: { [key]: { roots: [] } },
						})
					).error,
				).toBeTruthy();
				expect(s.fixture.seen).toEqual([]);
			} finally {
				await s.close();
			}
		}

		// Capacity + expiry + malformed answer
		const s2 = setup(true, { maxContinuations: 1, continuationMs: 40 });
		try {
			const params = { name: alias("a", "interactive"), arguments: {} };
			const first = (await raw(s2, params)).result;
			expect((await raw(s2, params)).error.message).toContain("capacity");
			await vi.waitFor(() => expect(s2.gateway.pendingContinuations).toBe(0), {
				timeout: 500,
				interval: 10,
			});
			expect(
				(await raw(s2, { ...params, requestState: first.requestState })).error
					.code,
			).toBe(-32602);

			const second = (await raw(s2, params)).result;
			const key = Object.keys(second.inputRequests)[0];
			expect(
				(
					await raw(s2, {
						...params,
						requestState: second.requestState,
						inputResponses: { [key]: { roots: "bad" } },
					})
				).error.code,
			).toBe(-32602);
		} finally {
			await s2.close();
		}

		// Incapable client
		const s3 = setup();
		const plain = new Client(
			{ name: "plain", version: "1" },
			{ versionNegotiation: { mode: { pin: "2026-07-28" } } },
		);
		try {
			await plain.connect(
				new StreamableHTTPClientTransport(new URL("https://gateway/mcp"), {
					fetch: (i, init) =>
						s3.gateway.handle(new Request(i, init), s3.runtime),
				}),
			);
			await expect(
				plain.callTool({ name: alias("a", "interactive"), arguments: {} }),
			).rejects.toThrow();
		} finally {
			await plain.close();
			await s3.close();
		}
	});
});
