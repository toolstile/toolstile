import { isIP } from "node:net";
import { APIError } from "better-auth/api";
import { digest } from "./digest";

const MAX_KEYS = 10_000;
/** A per-process fixed window of attempts by key; `take` is false once a key's window is full. */
export function attemptWindow(max: number, windowMs: number) {
	const windows = new Map<string, { count: number; resetsAt: number }>();
	return {
		take(key: string) {
			const now = Date.now();
			if (windows.size >= MAX_KEYS) {
				for (const [name, entry] of windows)
					if (entry.resetsAt <= now) windows.delete(name);
				// Still full: drop the oldest, so memory stays bounded.
				for (const name of windows.keys()) {
					if (windows.size < MAX_KEYS) break;
					windows.delete(name);
				}
			}
			const entry = windows.get(key);
			if (!entry || entry.resetsAt <= now) {
				windows.delete(key);
				windows.set(key, { count: 1, resetsAt: now + windowMs });
				return true;
			}
			if (entry.count >= max) return false;
			entry.count++;
			return true;
		},
	};
}

/** An IPv6 network of 64 bits belongs to one customer, who can use any address in it. */
function network(address: string) {
	if (isIP(address) !== 6) return address;
	const mapped = /^::ffff:([\d.]+)$/i.exec(address)?.[1];
	if (mapped) return mapped;
	const [left, right] = address.split("%")[0].split("::");
	const groups = left ? left.split(":") : [];
	const tail = right ? right.split(":") : [];
	while (groups.length + tail.length < 8) groups.push("0");
	return [...groups, ...tail]
		.slice(0, 4)
		.map((group) => Number.parseInt(group, 16).toString(16))
		.join(":");
}

/** Where a sign-in came from. */
export interface SignInSource {
	/** The address that opened the connection; a client cannot choose it. */
	peer: string;
	/** The client address the nearest proxy reported, or `peer` without one. */
	client: string;
}
/**
 * Password attempts, counted per account so that clients a proxy makes look alike cannot use up
 * each other's attempts. One reported client address gets 3 per 10 seconds for an account. That
 * address may be invented, so all of them together get 30 a minute per connecting address, more
 * than a single honest address can reach.
 */
export function signInAttempts() {
	const perClient = attemptWindow(3, 10_000);
	const perPeer = attemptWindow(30, 60_000);
	return (source: SignInSource, email: string) => {
		const account = digest(email.trim().toLowerCase());
		const peer = network(source.peer);
		if (
			!perClient.take(`${peer}|${network(source.client)}|${account}`) ||
			!perPeer.take(`${peer}|${account}`)
		)
			throw new APIError("TOO_MANY_REQUESTS", {
				message: "Too many requests. Please try again later.",
			});
	};
}
