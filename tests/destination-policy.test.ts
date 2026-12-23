import { createServer } from "node:http";
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { afterAll, expect, it } from "vitest";
import {
	createDestinationPolicy,
	DestinationError,
	type DestinationOptions,
	fetchWithoutRedirects,
	permittedAddress,
	upstreamUnreachable,
	validateUpstreamHeaders,
} from "../packages/gateway/src/index";

const server = createServer(async (req, res) => {
	if (req.url === "/redirect") {
		res.writeHead(302, { Location: "/" });
		res.end();
		return;
	}
	let body = "";
	for await (const c of req) body += c;
	res.setHeader("Content-Type", "application/json");
	res.end(
		JSON.stringify({
			method: req.method,
			header: req.headers["x-fixture"],
			body,
		}),
	);
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

it("enforces HTTPS/443, private network HTTP rules, IPv6 literals, metadata IP blocking and advice", async () => {
	const options: DestinationOptions = {
		protocols: ["https:"],
		ports: [443],
		resolve: async (h) => {
			if (h === "missing.invalid")
				throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
			return [
				{ address: h === "localhost" ? "127.0.0.1" : "1.1.1.1", family: 4 },
			];
		},
	};
	const strict = createDestinationPolicy({
		...options,
		allowPrivateNetworks: async () => false,
	});
	await expect(
		strict.validateDestination(new URL("https://example.invalid/mcp")),
	).resolves.toBeUndefined();
	for (const [url, advice] of [
		["javascript:alert(1)", "Use an https:// address."],
		["http://example.invalid/mcp", "Use an https:// address."],
		[
			"https://user:pass@example.invalid",
			"Remove the user name, password or # part from the address.",
		],
		[
			"https://example.invalid:444",
			"Use an https:// address without a port number.",
		],
		[
			"http://localhost/mcp",
			"This address is on a private network, and this server doesn't allow those. An operator can allow private networks in Settings, under Instance.",
		],
		[
			"http://169.254.169.254/latest/meta-data",
			"Private and local network addresses can't be connected.",
		],
		[
			"https://missing.invalid/mcp",
			"No server was found at this address. Check the address, then try again.",
		],
	]) {
		const err = await strict.validateDestination(new URL(url)).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(err, url).toBeInstanceOf(DestinationError);
		expect((err as DestinationError).advice, url).toBe(advice);
	}
	// A policy fixed in code has no setting to change, so its advice names none.
	for (const fixed of [{}, { allowPrivateNetworks: false }])
		await expect(
			createDestinationPolicy({ ...options, ...fixed }).validateDestination(
				new URL("https://localhost/mcp"),
			),
		).rejects.toMatchObject({
			advice: "Private and local network addresses can't be connected.",
		});
	for (const entries of [
		[],
		[
			{ address: "1.1.1.1", family: 4 },
			{ address: "127.0.0.1", family: 4 },
		],
	])
		await expect(
			createDestinationPolicy({
				resolve: async () => entries,
			}).validateDestination(new URL("https://example.invalid")),
		).rejects.toThrow();

	// Private networks: plain HTTP only for private destinations
	const answers: Record<string, string[]> = {
		"public.invalid": ["1.1.1.1"],
		"mixed.invalid": ["10.0.0.5", "1.1.1.1"],
		"lan.invalid": ["192.168.1.20"],
	};
	const open = createDestinationPolicy({
		allowPrivateNetworks: true,
		resolve: async (h) =>
			(answers[h] ?? []).map((address) => ({ address, family: 4 })),
	});
	for (const url of [
		"http://public.invalid/mcp",
		"http://1.1.1.1/mcp",
		"http://mixed.invalid/mcp",
	])
		await expect(open.validateDestination(new URL(url)), url).rejects.toThrow(
			DestinationError,
		);
	for (const url of [
		"http://127.0.0.1:8080/mcp",
		"http://[::1]/mcp",
		"http://lan.invalid/mcp",
		"https://public.invalid/mcp",
	])
		await expect(
			open.validateDestination(new URL(url)),
			url,
		).resolves.toBeUndefined();

	// Bracketed IPv6 literal without DNS + metadata addresses always blocked
	expect(permittedAddress("[2606:4700:4700::1111]")).toBe(true);
	expect(permittedAddress("[::1]")).toBe(false);
	await expect(
		createDestinationPolicy({
			protocols: ["https:"],
			ports: [443],
			resolve: async () => {
				throw new Error("no DNS");
			},
		}).validateDestination(new URL("https://[2606:4700:4700::1111]/mcp")),
	).resolves.toBeUndefined();
	for (const ip of [
		"169.254.169.254",
		"fd00:ec2::254",
		"::ffff:169.254.169.254",
		"::a9fe:a9fe",
		"64:ff9b::a9fe:a9fe",
	]) {
		expect(permittedAddress(ip, false)).toBe(false);
		expect(permittedAddress(ip, true)).toBe(false);
	}
	expect(permittedAddress("fd00:ec2::253", true)).toBe(true);
});

it("preserves Request options, rejects unsafe headers/redirects, classifies unreachables and aborts DNS cleanly", async () => {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("No port");
	const base = `http://127.0.0.1:${addr.port}`;
	const policy = createDestinationPolicy({ allowPrivateNetworks: true });
	expect(
		await (
			await policy.fetch(
				new Request(base, {
					method: "POST",
					headers: { "x-fixture": "preserved" },
					body: "payload",
				}),
			)
		).json(),
	).toEqual({ method: "POST", header: "preserved", body: "payload" });
	await expect(
		policy.fetch(`${base}/redirect`, { redirect: "follow" }),
	).rejects.toThrow();
	await expect(
		createDestinationPolicy({ allowPrivateNetworks: false }).fetch(base),
	).rejects.toThrow();

	// Unsafe headers & fetchWithoutRedirects
	expect(validateUpstreamHeaders({ Authorization: "Bearer f" })).toEqual({
		Authorization: "Bearer f",
	});
	for (const h of [
		{ Host: "x" },
		{ "Mcp-Session-Id": "x" },
		{ "x-t": "a\r\nb" },
		{ "bad key": "v" },
	] as Record<string, string>[])
		expect(() => validateUpstreamHeaders(h, { message: "Denied" })).toThrow(
			"Denied",
		);
	let cancelled = false;
	await expect(
		fetchWithoutRedirects(
			async (_i, init) => {
				expect(init?.redirect).toBe("manual");
				return new Response(
					new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
					{ status: 307, headers: { location: "https://other.invalid/" } },
				);
			},
			"https://upstream.invalid/",
			{ redirect: "error" },
		),
	).rejects.toThrow("Upstream redirects are not permitted");
	expect(cancelled).toBe(true);

	// upstreamUnreachable classification
	const timeout = new TypeError("fetch failed", {
		cause: Object.assign(new Error("Connect Timeout"), {
			code: "UND_ERR_CONNECT_TIMEOUT",
		}),
	});
	expect(upstreamUnreachable(timeout)).toBe("UND_ERR_CONNECT_TIMEOUT");
	expect(
		upstreamUnreachable(new SdkError(SdkErrorCode.RequestTimeout, "timeout")),
	).toBe(SdkErrorCode.RequestTimeout);
	expect(upstreamUnreachable(new DOMException("t", "TimeoutError"))).toBe(
		"TimeoutError",
	);
	expect(
		upstreamUnreachable(
			new TypeError("fetch failed", {
				cause: new DestinationError("f", "network"),
			}),
		),
	).toBeUndefined();

	// Signal abort before & during DNS without unhandled rejections
	const unhandled: unknown[] = [];
	const onUnhandled = (r: unknown) => unhandled.push(r);
	process.on("unhandledRejection", onUnhandled);
	try {
		let lookups = 0,
			settle: (() => void) | undefined;
		const stalled = createDestinationPolicy({
			resolve: () => {
				lookups++;
				return new Promise((_, rej) => {
					settle = () => rej(new Error("late"));
				});
			},
		});
		const pre = new AbortController();
		pre.abort(new Error("pre-aborted"));
		await expect(
			stalled.fetch("https://stalled.invalid/", { signal: pre.signal }),
		).rejects.toThrow("pre-aborted");
		expect(lookups).toBe(0);
		const during = new AbortController();
		const p = stalled.fetch("https://stalled.invalid/", {
			signal: during.signal,
		});
		await new Promise((r) => setTimeout(r, 10));
		during.abort(new Error("mid-dns"));
		await expect(p).rejects.toThrow("mid-dns");
		settle?.();
		await new Promise((r) => setTimeout(r, 15));
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});
