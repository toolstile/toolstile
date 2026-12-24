import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createDestinationPolicy } from "../packages/gateway/src/network";
import { runsOnBun } from "./pinned-connections";

const agents = vi.hoisted((): unknown[] => []);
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
		servers.splice(0).map((s) => new Promise((r) => s.close(r))),
	);
});
async function listen(
	host: string,
	handle: Parameters<typeof createServer>[1],
	port = 0,
) {
	const s = createServer(handle);
	servers.push(s);
	await new Promise<void>((r) => s.listen(port, host, r));
	return (s.address() as AddressInfo).port;
}
const resolvesTo =
	(...addrs: string[]) =>
	async () =>
		addrs.map((address) => ({
			address,
			family: address.includes(":") ? 6 : 4,
		}));

it("configures undici attempt timeouts, falls back on refusal/timeout, refuses reset retry and bypasses proxies", async () => {
	agents.length = 0;
	createDestinationPolicy();
	expect(agents).toHaveLength(runsOnBun ? 0 : 3);
	for (const o of agents)
		expect(o).toMatchObject({
			// Past the ten minutes a call may stay silent, which undici's default is not.
			headersTimeout: 11 * 60_000,
			bodyTimeout: 11 * 60_000,
			connect: {
				autoSelectFamily: true,
				autoSelectFamilyAttemptTimeout: 2_000,
				lookup: expect.any(Function),
			},
		});

	// Refused v4 falls back to v6 keeping Host
	const p1 = await listen("::1", (req, res) =>
		res.end(`host=${req.headers.host}`),
	);
	const res1 = await createDestinationPolicy({
		allowPrivateNetworks: true,
		resolve: resolvesTo("127.0.0.1", "::1"),
	}).fetch(`http://upstream.test:${p1}/mcp`, { method: "POST", body: "{}" });
	expect(await res1.text()).toBe(`host=upstream.test:${p1}`);

	// Reset connection is never retried
	let repeated = 0;
	const p2 = await listen("127.0.0.1", (req) => req.socket.destroy());
	await listen(
		"::1",
		(_req, res) => {
			repeated++;
			res.end();
		},
		p2,
	);
	await expect(
		createDestinationPolicy({
			allowPrivateNetworks: true,
			resolve: resolvesTo("127.0.0.1", "::1"),
		}).fetch(`http://upstream.test:${p2}/mcp`, { method: "POST", body: "{}" }),
	).rejects.toThrow("fetch failed");
	expect(repeated).toBe(0);

	// Unresponsive address moves on to next
	const p3 = await listen("::1", (_req, res) => res.end("ok"));
	const res3 = await createDestinationPolicy({
		allowPrivateNetworks: true,
		resolve: resolvesTo("10.255.255.1", "::1"),
	}).fetch(`http://upstream.test:${p3}/mcp`, {
		signal: AbortSignal.timeout(10_000),
	});
	expect(await res3.text()).toBe("ok");

	// Ignores HTTP_PROXY / HTTPS_PROXY
	let proxied = 0;
	const proxy = await listen("127.0.0.1", (_req, res) => {
		proxied++;
		res.statusCode = 502;
		res.end();
	});
	const p4 = await listen("127.0.0.1", (_req, res) => res.end("direct"));
	vi.stubEnv("HTTP_PROXY", `http://127.0.0.1:${proxy}`);
	vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${proxy}`);
	try {
		expect(
			await (
				await createDestinationPolicy({
					allowPrivateNetworks: true,
					resolve: resolvesTo("127.0.0.1"),
				}).fetch(`http://upstream.test:${p4}/mcp`)
			).text(),
		).toBe("direct");
		expect(proxied).toBe(0);
	} finally {
		vi.unstubAllEnvs();
	}
}, 15_000);
