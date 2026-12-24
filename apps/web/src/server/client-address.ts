import { isIP } from "node:net";
import type { SignInSource } from "@toolstile/auth";

/** Set on every authentication request, replacing whatever the client sent. */
const peerHeader = "x-toolstile-peer";

/**
 * The request with the addresses sign-in limits count by. The peer opened the connection. The
 * last `X-Forwarded-For` entry is the one the nearest proxy wrote; earlier entries, and all of
 * them without a proxy, are the client's own claim, so limits never rely on it alone
 * (signInAttempts). Better Auth reads its client address from `X-Forwarded-For` too and
 * accepts only a single one.
 */
export function withClientAddress(request: Request) {
	const peer = (request as { ip?: string }).ip ?? "";
	const reported =
		request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
	const client = [reported, peer].find((address) => isIP(address));
	const headers = new Headers(request.headers);
	headers.set(peerHeader, peer);
	if (client) headers.set("x-forwarded-for", client);
	else headers.delete("x-forwarded-for");
	// The server's request is a wrapper that the constructor does not accept; copy its fields.
	return new Request(request.url, {
		method: request.method,
		headers,
		body: request.body,
		signal: request.signal,
		duplex: "half",
	} as RequestInit);
}
export function signInSource(headers: Headers): SignInSource {
	const peer = headers.get(peerHeader) ?? "";
	return { peer, client: headers.get("x-forwarded-for") ?? peer };
}
