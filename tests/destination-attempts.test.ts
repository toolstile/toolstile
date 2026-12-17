import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createDestinationPolicy } from "../packages/gateway/src/network";
import { runsOnBun } from "./pinned-connections";

const agents = vi.hoisted((): unknown[] => []);
// The gateway's own undici copy; the repository root does not install one.
vi.mock("../packages/gateway/node_modules/undici", async (original) => {
	const undici =
		await original<typeof import("../packages/gateway/node_modules/undici")>();
	return {
		...undici,
		Agent: class extends undici.Agent {
			constructor(options: ConstructorParameters<typeof undici.Agent>[0]) {
				super(options);
				agents.push(options);
			}
		},
	};
});

const servers: Server[] = [];
afterEach(async () => {
	await Promise.all(
		servers
			.splice(0)
			.map((server) => new Promise((done) => server.close(done))),
	);
});
/** Listens on one loopback address; `port` reuses another fixture's port number. */
async function listen(
	host: string,
	handle: Parameters<typeof createServer>[1],
	port = 0,
) {
	const server = createServer(handle);
	servers.push(server);
	await new Promise<void>((done) => server.listen(port, host, done));
	return (server.address() as AddressInfo).port;
}
const resolvesTo =
	(...addresses: string[]) =>
	async () =>
		addresses.map((address) => ({
			address,
			family: address.includes(":") ? 6 : 4,
		}));

it("gives each address of a distant upstream more than Node's 250 ms to connect", async () => {
	agents.length = 0;
	createDestinationPolicy();
	// Bun's undici is a stub that ignores dispatchers, so none is built there.
	expect(agents).toHaveLength(runsOnBun ? 0 : 3);
	// Public, private and plain-HTTP (private-only) dispatchers.
	for (const options of agents)
		expect(options).toMatchObject({
			connect: {
				autoSelectFamily: true,
				autoSelectFamilyAttemptTimeout: 2_000,
				lookup: expect.any(Function),
			},
		});
});

it("tries the next validated address when one refuses, keeping the Host header", async () => {
	const port = await listen("::1", (request, response) =>
		response.end(`host=${request.headers.host}`),
	);
	const policy = createDestinationPolicy({
		allowPrivateNetworks: true,
		// Nothing listens on IPv4 at this port, so that address refuses.
		resolve: resolvesTo("127.0.0.1", "::1"),
	});
	const response = await policy.fetch(`http://upstream.test:${port}/mcp`, {
		method: "POST",
		body: "{}",
	});
	expect(await response.text()).toBe(`host=upstream.test:${port}`);
});

it("does not repeat a request whose connection was reset", async () => {
	let repeated = 0;
	const port = await listen("127.0.0.1", (request) => request.socket.destroy());
	await listen(
		"::1",
		(_request, response) => {
			repeated++;
			response.end();
		},
		port,
	);
	const policy = createDestinationPolicy({
		allowPrivateNetworks: true,
		resolve: resolvesTo("127.0.0.1", "::1"),
	});
	await expect(
		policy.fetch(`http://upstream.test:${port}/mcp`, {
			method: "POST",
			body: "{}",
		}),
	).rejects.toThrow("fetch failed");
	expect(repeated).toBe(0);
});

it("moves on from an address that never answers", async () => {
	const port = await listen("::1", (_request, response) => response.end("ok"));
	const policy = createDestinationPolicy({
		allowPrivateNetworks: true,
		// A private address nothing answers on: the connection attempt times out.
		resolve: resolvesTo("10.255.255.1", "::1"),
	});
	const started = Date.now();
	const response = await policy.fetch(`http://upstream.test:${port}/mcp`, {
		signal: AbortSignal.timeout(10_000),
	});
	expect(await response.text()).toBe("ok");
	expect(Date.now() - started).toBeLessThan(6_000);
}, 15_000);

it("never sends through HTTP_PROXY or HTTPS_PROXY", async () => {
	let proxied = 0;
	const proxy = await listen("127.0.0.1", (_request, response) => {
		proxied++;
		response.statusCode = 502;
		response.end();
	});
	const port = await listen("127.0.0.1", (_request, response) =>
		response.end("direct"),
	);
	const policy = createDestinationPolicy({
		allowPrivateNetworks: true,
		resolve: resolvesTo("127.0.0.1"),
	});
	vi.stubEnv("HTTP_PROXY", `http://127.0.0.1:${proxy}`);
	vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${proxy}`);
	try {
		const response = await policy.fetch(`http://upstream.test:${port}/mcp`);
		expect(await response.text()).toBe("direct");
		expect(proxied).toBe(0);
	} finally {
		vi.unstubAllEnvs();
	}
});
