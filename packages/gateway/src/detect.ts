import { isIP } from "node:net";
import {
	Client,
	SSEClientTransport,
	StreamableHTTPClientTransport,
	UnauthorizedError,
} from "@modelcontextprotocol/client";

import type { ConnectionStatus } from "@toolstile/database/connection-status";
import { fetchWithoutRedirects, upstreamUnreachable } from "./network";
import { withSessionCleanup } from "./upstream-cleanup";

type Transport = "http" | "sse";
type Authentication = "headers" | "oauth";
export interface DetectedConnection {
	transport: Transport;
	authentication: Authentication;
	status: ConnectionStatus;
	/** The server answered and refused the given credentials (header authentication only). */
	refused?: true;
}

export function connectionLabel(value: string) {
	const url = new URL(value);
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	return (
		isIP(hostname) ||
		hostname === "localhost" ||
		hostname.endsWith(".localhost")
			? `${url.host}${url.pathname}`
			: hostname.replace(/^(www|mcp)\./i, "")
	).slice(0, 100);
}

/**
 * Hosts whose MCP servers answer the handshake and tool list without a token and check it on
 * each tool call, as Google's Workspace servers (Gmail and others) do. Elsewhere a server that
 * answers without a token is taken to work without sign-in, even when it also offers sign-in
 * (Context7, Hugging Face and others publish metadata for optional sign-in).
 */
const signInPerCallHosts = [/\.googleapis\.com$/];

/** Largest protected resource metadata document read while detecting sign-in. */
const resourceMetadataMaxBytes = 64 * 1024;

/**
 * Whether a server on a `signInPerCallHosts` host publishes OAuth protected resource metadata
 * for this exact address (RFC 9728): its path-specific well-known document names an
 * authorization server and the address as its resource.
 */
async function publishesSignIn(
	url: string,
	send: typeof fetch,
	signal: AbortSignal,
) {
	const address = new URL(url);
	if (!signInPerCallHosts.some((host) => host.test(address.hostname)))
		return false;
	const path = address.pathname.replace(/\/$/, "");
	const document = new URL(
		`/.well-known/oauth-protected-resource${path}`,
		address.origin,
	);
	try {
		const response = await fetchWithoutRedirects(send, document, {
			headers: { accept: "application/json" },
			signal,
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			return false;
		}
		const declared = Number(response.headers.get("content-length"));
		if (declared > resourceMetadataMaxBytes) {
			await response.body?.cancel().catch(() => {});
			return false;
		}
		const text = await response.text();
		if (Buffer.byteLength(text) > resourceMetadataMaxBytes) return false;
		const metadata: unknown = JSON.parse(text);
		if (!metadata || typeof metadata !== "object") return false;
		const { resource, authorization_servers: servers } = metadata as Record<
			string,
			unknown
		>;
		const same = (value: string) => {
			const parsed = URL.parse(value);
			return (
				!!parsed &&
				parsed.origin === address.origin &&
				parsed.pathname.replace(/\/$/, "") === path
			);
		};
		return (
			typeof resource === "string" &&
			same(resource) &&
			Array.isArray(servers) &&
			servers.some((server) => typeof server === "string")
		);
	} catch {
		return false;
	}
}

/** Call only after destination validation, with the runtime's policy-guarded fetch.
 * The fetch must also validate every subsequent destination (including SSE endpoints).
 * Probes deliberately bypass gateway activity/admission/capture hooks.
 */
export async function detectConnection({
	url,
	headers = {},
	fetch: send,
	timeoutMs = 8_000,
	transport = "auto",
	authentication = "auto",
	probe = false,
}: {
	url: string;
	headers?: Record<string, string>;
	fetch: typeof fetch;
	timeoutMs?: number;
	transport?: Transport | "auto";
	authentication?: Authentication | "auto";
	/** Make a real request even when transport and authentication are both given. */
	probe?: boolean;
}): Promise<DetectedConnection> {
	if (!probe && transport !== "auto" && authentication !== "auto")
		return {
			transport,
			authentication,
			status:
				authentication === "oauth" ? "authentication required" : "configured",
		};
	const hasAuthorization = new Headers(headers).has("authorization");
	const choices: Transport[] =
		transport === "auto" ? ["http", "sse"] : [transport];
	const deadline = Date.now() + timeoutMs;
	for (const [index, choice] of choices.entries()) {
		// Reserve time for legacy fallback even when the HTTP endpoint hangs.
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		const controller = new AbortController();
		const budget = Math.max(
			1,
			Math.floor(remaining / (choices.length - index)),
		);
		let unauthorized = false;
		const guardedFetch: typeof fetch = async (input, init) => {
			const signals = [controller.signal];
			const signal =
				init?.signal ?? (input instanceof Request ? input.signal : null);
			if (signal) signals.push(signal);
			const response = await fetchWithoutRedirects(send, input, {
				...init,
				signal: AbortSignal.any(signals),
			});
			if (
				response.status === 401 ||
				(!response.ok && response.headers.has("www-authenticate"))
			) {
				unauthorized = true;
				await response.body?.cancel().catch(() => {});
				throw new UnauthorizedError();
			}
			return response;
		};
		const client = new Client(
			{ name: "toolstile-connection-probe", version: "0.1.0" },
			{ versionNegotiation: { mode: choice === "sse" ? "legacy" : "auto" } },
		);
		const options = { requestInit: { headers }, fetch: guardedFetch };
		const upstream =
			choice === "sse"
				? new SSEClientTransport(new URL(url), options)
				: new StreamableHTTPClientTransport(new URL(url), options);
		withSessionCleanup(client, upstream);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				client.connect(upstream, {
					signal: controller.signal,
					timeout: budget,
				}),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						controller.abort();
						reject(
							new DOMException("Connection probe timed out", "TimeoutError"),
						);
					}, budget);
				}),
			]);
			const resolved =
				authentication !== "auto"
					? authentication
					: !hasAuthorization &&
						  (await publishesSignIn(url, send, controller.signal))
						? "oauth"
						: "headers";
			return {
				transport: choice,
				authentication: resolved,
				status: resolved === "oauth" ? "authentication required" : "reachable",
			};
		} catch (error) {
			if (
				unauthorized ||
				error instanceof UnauthorizedError ||
				(error instanceof Error && error.name === "UnauthorizedError")
			) {
				const resolved =
					authentication !== "auto"
						? authentication
						: hasAuthorization
							? "headers"
							: "oauth";
				return resolved === "oauth"
					? {
							transport: choice,
							authentication: resolved,
							status: "authentication required",
						}
					: {
							transport: choice,
							authentication: resolved,
							status: "needs attention",
							refused: true,
						};
			}
			// Only the reason is logged: the URL and headers may carry credentials.
			console.warn(
				"MCP connection probe failed",
				upstreamUnreachable(error) ??
					(error instanceof Error ? error.name : "unknown"),
			);
		} finally {
			clearTimeout(timer);
			await client.close().catch(() => {});
			controller.abort();
			await upstream.close().catch(() => {});
		}
	}
	return {
		transport: transport === "auto" ? "http" : transport,
		authentication: authentication === "auto" ? "headers" : authentication,
		status: "needs attention",
	};
}

/**
 * The check before saving a confirmed address: real requests to exactly this URL with the
 * chosen settings (each transport in turn when none is chosen), never another path and never
 * a rewritten address. `ok` is false when no transport answered as an MCP server, or the
 * server refused the credentials given for header authentication.
 */
export async function checkConnection(
	options: Omit<Parameters<typeof detectConnection>[0], "probe">,
) {
	const detected = await detectConnection({ ...options, probe: true });
	return { ...detected, ok: detected.status !== "needs attention" };
}

/** Endpoint paths many MCP servers use, tried in order when an address has no path. */
export const commonServerPaths = ["/mcp", "/sse"] as const;

/**
 * Detects a connection like `detectConnection`. When an address without a path (or only "/")
 * does not answer as an MCP server, the common MCP paths on the same host are tried in order;
 * the first one that answers is returned as `url`. Otherwise `url` is the address as given.
 * The same guarded fetch checks every attempt, so no other destination is reached.
 */
export async function detectServerAddress(
	options: Parameters<typeof detectConnection>[0],
): Promise<DetectedConnection & { url: string }> {
	const timeoutMs = options.timeoutMs ?? 8_000;
	const first = await detectConnection(options);
	const given = new URL(options.url);
	if (
		first.status !== "needs attention" ||
		(given.pathname !== "/" && given.pathname !== "") ||
		given.search ||
		// Explicit settings skip probing, so another path would tell nothing more.
		(options.transport !== undefined &&
			options.transport !== "auto" &&
			options.authentication !== undefined &&
			options.authentication !== "auto")
	)
		return { ...first, url: options.url };
	// Fallbacks share one more probe budget, so a host that hangs is not waited on twice per path.
	const deadline = Date.now() + timeoutMs;
	for (const path of commonServerPaths) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		const candidate = new URL(given);
		candidate.pathname = path;
		const detected = await detectConnection({
			...options,
			url: candidate.href,
			timeoutMs: remaining,
		});
		if (detected.status !== "needs attention")
			return { ...detected, url: candidate.href };
	}
	return { ...first, url: options.url };
}
