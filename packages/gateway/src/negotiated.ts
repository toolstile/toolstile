import type { Client, PriorDiscovery } from "@modelcontextprotocol/client";
import type { Kind, Runtime, Upstream } from "./index";
import { upstreamIdentity } from "./sessions";

/** A server that adds a protocol revision is noticed within this time. */
const lifetimeMs = 10 * 60_000;
const maxServers = 1_000;
/** Larger capabilities are not worth keeping; the server is asked again instead. */
const maxCapabilityBytes = 16 * 1024;
type Negotiated = { prior: PriorDiscovery; expires: number };
/** In insertion order, so the first is the oldest. */
const servers = new Map<string, Negotiated>();

/** Requests that open a connection only for themselves. A dashboard check and a subscription
 * always ask the server what it supports now. */
const singleRequests = new Set([
	"routing",
	"tools/list",
	"tools/call",
	"resources/list",
	"resources/templates/list",
	"resources/read",
	"prompts/list",
	"prompts/get",
	"completion/complete",
]);

/**
 * The protocol revision one agent's connection last agreed on, so its next request skips the
 * `server/discover` question. It belongs to that agent, account and credential alone, and holds
 * no session or credential. It never decides access.
 */
export function negotiatedProtocol(
	runtime: Runtime,
	upstream: Upstream,
	purpose: string,
	kind?: Kind,
) {
	const key =
		runtime.sessionKey &&
		JSON.stringify([runtime.sessionKey, upstreamIdentity(upstream)]);
	/** What to connect with; nothing when the server has to be asked. */
	function recall(): PriorDiscovery | undefined {
		const known = key ? servers.get(key) : undefined;
		if (!known || !singleRequests.has(purpose)) return undefined;
		if (known.expires <= Date.now()) {
			forget();
			return undefined;
		}
		const { prior } = known;
		if (prior.kind === "legacy") return prior;
		// The server may offer by now what it did not then. (The earlier revision's handshake
		// always says what the server offers.)
		const { capabilities } = prior.discover;
		return kind &&
			capabilities[kind] &&
			(purpose !== "completion/complete" || capabilities.completions)
			? prior
			: undefined;
	}
	function forget() {
		if (key) servers.delete(key);
	}
	return {
		prior: recall(),
		forget,
		/** Keeps what `client` agreed on after asking the server. */
		remember(client: Client) {
			if (!key) return;
			const discover = client.getDiscoverResult();
			let prior: PriorDiscovery = { kind: "legacy" };
			if (client.getProtocolEra() === "modern") {
				if (
					!discover ||
					Buffer.byteLength(JSON.stringify(discover.capabilities)) >
						maxCapabilityBytes
				)
					return;
				const { instructions: _, _meta: __, ...kept } = discover;
				prior = { kind: "modern", discover: kept };
			}
			servers.delete(key);
			if (servers.size >= maxServers)
				servers.delete(servers.keys().next().value as string);
			servers.set(key, { prior, expires: Date.now() + lifetimeMs });
		},
	};
}
