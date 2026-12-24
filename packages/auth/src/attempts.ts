import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { APIError } from "better-auth/api";
import { digest } from "./digest";

const SLOTS = 65_536;
/**
 * A per-process fixed window of attempts by key; `take` is false once a key's window is full.
 * Memory is fixed and a running count is never dropped to make room, so a flood of other keys
 * cannot reset one. Keys that fall into the same slot share its count, which can only make the
 * limit stricter; the salt keeps anyone from choosing which keys those are.
 */
export function attemptWindow(max: number, windowMs: number) {
	const salt = randomBytes(16);
	const counts = new Uint32Array(SLOTS);
	const resetsAt = new Float64Array(SLOTS);
	return {
		take(key: string) {
			const now = Date.now();
			const slot =
				createHash("sha256").update(salt).update(key).digest().readUInt32BE() %
				SLOTS;
			if (resetsAt[slot] <= now) {
				counts[slot] = 0;
				resetsAt[slot] = now + windowMs;
			}
			if (counts[slot] >= max) return false;
			counts[slot]++;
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
