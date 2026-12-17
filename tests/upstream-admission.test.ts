import { expect, it, vi } from "vitest";
import {
	emptyRules,
	openUpstream,
	type Runtime,
	type Upstream,
} from "../packages/gateway/src/index";
import { defined } from "./assertions";
import { sessionFixture as fixture } from "./helpers";

const mkUpstream = (id: string): Upstream => ({
	id,
	label: "Fixture",
	url: "https://fixture/mcp",
	transport: "http",
	headers: {},
	rules: [{ ...emptyRules(), full: true }],
});

it("rejects JSON-RPC batches and unreadable POST bodies before admission or forwarding", async () => {
	const f = fixture(),
		up = mkUpstream("guard");
	const send = vi.fn(f.request),
		admit = vi.fn(async () => {});
	const runtime: Runtime = {
		connections: async () => [up],
		admit,
		record: async () => {},
		validateDestination: async () => {},
		fetch: send,
	};
	const client = await openUpstream(
		runtime,
		up,
		"tools/list",
		undefined,
		"tools",
	);
	try {
		send.mockClear();
		admit.mockClear();
		const transport = defined(client.transport);
		await expect(
			transport.send([
				{
					jsonrpc: "2.0",
					id: 99,
					method: "tools/call",
					params: { name: "forbidden" },
				},
			] as unknown as Parameters<typeof transport.send>[0]),
		).rejects.toThrow("JSON-RPC batches are not supported");

		const wire = (transport as unknown as { _fetch: typeof fetch })._fetch;
		const call = JSON.stringify({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "forbidden" },
		});
		for (const init of [
			{ method: "POST", body: call, headers: { "content-type": "text/plain" } },
			{ method: "POST", body: new TextEncoder().encode(call) },
			{
				method: "POST",
				body: "null",
				headers: { "content-type": "application/json" },
			},
		])
			await expect(wire(up.url, init)).rejects.toThrow(
				"Unsupported upstream request body",
			);
		await expect(
			wire(
				new Request(up.url, {
					method: "POST",
					body: call,
					headers: { "content-type": "application/json" },
				}),
			),
		).rejects.toThrow("Unsupported upstream request body");
		expect(admit).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	} finally {
		await client.close();
		await f.close();
	}
});

it("marks catalog list checks vs invocation checks", async () => {
	const f = fixture(),
		up = mkUpstream("catalog");
	const check = vi.fn(async () => {});
	const runtime: Runtime = {
		connections: async () => [up],
		check,
		admit: async () => {},
		record: async () => {},
		validateDestination: async () => {},
		fetch: f.request,
	};
	try {
		for (const [purpose, catalog] of [
			["tools/list", true],
			["resources/templates/list", true],
			["discovery", true],
			["routing", true],
			["tools/call", false],
			["resources/read", false],
		] as const) {
			check.mockClear();
			const c = await openUpstream(runtime, up, purpose, "x", "tools");
			await c.close();
			expect(check).toHaveBeenCalledWith("catalog", "tools", "x", { catalog });
		}
	} finally {
		await f.close();
	}
});
