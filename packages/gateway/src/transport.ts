import { connect, isIP } from "node:net";
import { Agent, fetch } from "undici";

export { Agent };
/**
 * Bun replaces the undici package with a stub whose Agent is empty and whose fetch
 * ignores `dispatcher`, so a connection-time address check would never run there.
 */
export const runsOnBun = Boolean(process.versions.bun);
/** Node connects through the address-pinning dispatcher and never follows redirects. */
export const send = (
	input: string,
	init: Omit<NonNullable<Parameters<typeof fetch>[1]>, "redirect">,
) => fetch(input, { ...init, redirect: "error" });

/**
 * Failures to open a connection, after which the next validated address is tried. A
 * reset is not one: the request may already have arrived, and a tool call must not repeat.
 */
const connectFailures = new Set([
	"ECONNREFUSED",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EADDRNOTAVAIL",
	"ETIMEDOUT",
]);
/** The address each host last answered on, tried first and without a reachability check. */
const answered = new Map<string, string>();
const answeredLimit = 1_000;

/** Opens and closes a TCP connection to `address`, failing after `timeout` milliseconds. */
function reachable(
	address: string,
	port: number,
	timeout: number,
	signal: AbortSignal,
) {
	return new Promise<void>((resolve, reject) => {
		const socket = connect({ host: address, port, timeout });
		const settle = (error?: Error) => {
			signal.removeEventListener("abort", abort);
			socket.destroy();
			if (error) reject(error);
			else resolve();
		};
		const abort = () => settle(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		socket.once("connect", () => settle());
		socket.once("timeout", () =>
			settle(
				Object.assign(new Error(`connect ETIMEDOUT ${address}:${port}`), {
					code: "ETIMEDOUT",
				}),
			),
		);
		socket.once("error", settle);
	});
}

/**
 * Bun sends the request only to the addresses validated for `url`, keeping its Host
 * header and TLS server name, so the name is never resolved again. Bun checks the
 * certificate against that name and never reuses a connection opened for another one.
 * `proxy: false` keeps HTTP(S)_PROXY, which Bun's fetch would otherwise follow, from
 * carrying the request elsewhere. `timeout: false` turns off Bun's own limit on a silent
 * connection (five minutes by default), so `signal` alone ends the request and its body.
 *
 * Addresses are tried IPv4 first, the one that last answered for this host before the
 * rest. Before sending to an address with others left to try, a TCP connection checks
 * that it accepts connections within `attemptTimeout`, as Node does for each address;
 * the request itself is sent once. Errors follow undici's shape: `TypeError("fetch
 * failed")` with the cause.
 */
export async function sendPinned(
	url: URL,
	addresses: readonly { address: string }[],
	init: {
		method: string;
		headers: Record<string, string>;
		body?: ArrayBuffer;
		signal: AbortSignal;
	},
	attemptTimeout: number,
): Promise<Response> {
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
	const key = `${url.protocol}//${url.host}`;
	const known = answered.get(key);
	const ordered = [...new Set(addresses.map(({ address }) => address))].sort(
		(a, b) => Number(b === known) - Number(a === known) || isIP(a) - isIP(b),
	);
	let failure: unknown;
	for (const [index, address] of ordered.entries()) {
		try {
			if (address !== known && index < ordered.length - 1)
				await reachable(address, port, attemptTimeout, init.signal);
			const target = new URL(url);
			target.hostname = isIP(address) === 6 ? `[${address}]` : address;
			const response = await globalThis.fetch(target, {
				...init,
				headers: { ...init.headers, host: url.host },
				redirect: "error",
				proxy: false,
				timeout: false,
				// An IP literal has no name to send; Node also omits SNI for one.
				...(url.protocol === "https:" && !isIP(hostname)
					? { tls: { serverName: hostname } }
					: {}),
			} as RequestInit);
			answered.delete(key);
			if (answered.size >= answeredLimit)
				answered.delete(answered.keys().next().value as string);
			answered.set(key, address);
			return response;
		} catch (error) {
			if (init.signal.aborted) throw init.signal.reason;
			failure = error;
			if (!connectFailures.has((error as { code?: unknown }).code as string))
				break;
		}
	}
	throw new TypeError("fetch failed", { cause: failure });
}
