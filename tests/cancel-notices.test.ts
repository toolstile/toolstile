import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createDestinationPolicy,
	createMcpGateway,
	emptyRules,
	type Runtime,
	resourceAlias,
} from "../packages/gateway/src/index";
import { upstreamLimits } from "../packages/gateway/src/limits";
import { subscriptionFixture } from "./helpers";

const defaults = { ...upstreamLimits };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	Object.assign(upstreamLimits, defaults);
});

/** A server that takes a cancellation and then stays silent, before or after its headers. */
async function silentServer(silent: "headers" | "body") {
	const notices: { method: string; params: { requestId: string } }[] = [];
	let cut = 0;
	const server = createServer(async (request, response) => {
		response.on("close", () => cut++);
		let body = "";
		for await (const chunk of request) body += chunk;
		notices.push(JSON.parse(body));
		if (silent === "body") {
			response.writeHead(202, { "content-type": "text/plain" });
			response.write("accepted");
		}
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	cleanups.push(() => {
		server.closeAllConnections();
		return new Promise((done) => server.close(done));
	});
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}/`, notices, cut: () => cut };
}
/** An agent subscribed through the gateway to a server that never answers a cancellation. */
async function setup(silent: "headers" | "body") {
	const fixture = await subscriptionFixture();
	cleanups.push(() => fixture.close());
	const server = await silentServer(silent);
	const policy = createDestinationPolicy({ allowPrivateNetworks: true });
	const runtime: Runtime = {
		sessionKey: "owner:agent",
		connections: async () => [
			{
				id: "a",
				label: "Fixture",
				url: fixture.url,
				transport: "http",
				headers: {},
				rules: [{ ...emptyRules(), full: true }],
			},
		],
		admit: async () => {},
		record: async () => {},
		validateDestination: policy.validateDestination,
		fetch: ((input, init) =>
			policy.fetch(
				String(init?.body).includes("notifications/cancelled")
					? server.url
					: input,
				init,
			)) as typeof fetch,
	};
	const gateway = createMcpGateway({ sweep: false });
	const client = new Client(
		{ name: "agent", version: "1" },
		{ versionNegotiation: { mode: "legacy" } },
	);
	await client.connect(
		new StreamableHTTPClientTransport(new URL("https://gateway/mcp"), {
			fetch: (input, init) => gateway.handle(new Request(input, init), runtime),
		}),
	);
	cleanups.push(async () => {
		await client.close();
		await gateway.close();
	});
	return { fixture, server, gateway, client };
}
const uri = resourceAlias("a", "docs://one");

describe.each(["headers", "body"] as const)(
	"a server that never finishes the %s of its answer to a cancellation",
	(silent) => {
		it("does not hold up an unsubscribe", async () => {
			upstreamLimits.cancelMs = 300;
			const s = await setup(silent);
			await s.client.subscribeResource({ uri });
			await s.client.unsubscribeResource({ uri }, { timeout: 3_000 });
			// The notice still went out, although the request it cancels had ended.
			expect(s.server.notices).toMatchObject([
				{
					method: "notifications/cancelled",
					params: { requestId: expect.stringContaining("listen:") },
				},
			]);
			await vi.waitFor(() => expect(s.server.cut()).toBe(1));
			await vi.waitFor(() => expect(s.fixture.bus.listenerCount).toBe(0));
		});

		it("does not hold up closing the gateway", async () => {
			upstreamLimits.cancelMs = 300;
			const s = await setup(silent);
			await s.client.subscribeResource({ uri });
			let closed = false;
			void s.gateway.close().then(() => {
				closed = true;
			});
			await vi.waitFor(() => expect(s.server.notices).toHaveLength(1));
			await vi.waitFor(() => expect(closed).toBe(true), { timeout: 3_000 });
			await vi.waitFor(() => expect(s.server.cut()).toBe(1));
		});
	},
);
