import { definePlugin } from "nitro";

/** Host names a plain HTTP origin may use: it is served only on this machine. */
const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
/** Pages whose address carries a signed authorization request. */
const signedPages = new Set(["/authorize-agent", "/consent-agent"]);

/**
 * Headers every response carries unless it sets its own (connector logos keep their
 * stricter policy). The policy only forbids framing, plugins and a changed base URL, so
 * the application's own inline bootstrap and StyleX styles are unaffected.
 */
export function securityHeaders(path: string, origin: URL | null) {
	return {
		"X-Frame-Options": "DENY",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": signedPages.has(path) ? "no-referrer" : "same-origin",
		"Content-Security-Policy":
			"frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
		...(origin?.protocol === "https:"
			? { "Strict-Transport-Security": "max-age=31536000" }
			: {}),
	};
}
function secured(response: Response, headers: Record<string, string>) {
	const apply = (target: Headers) => {
		for (const [name, value] of Object.entries(headers))
			if (!target.has(name)) target.set(name, value);
	};
	try {
		apply(response.headers);
		return response;
	} catch {
		// Redirects and fetched responses have immutable headers; copy them once.
		const copy = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: new Headers(response.headers),
		});
		apply(copy.headers);
		return copy;
	}
}

/**
 * DNS rebinding: a web page can point its own host name at 127.0.0.1 and then reach a
 * loopback-only instance as a same-origin request. Its Host header still names that page,
 * so an instance on a plain HTTP loopback origin answers only requests addressed to it.
 * HTTPS origins sit behind a TLS proxy that already routes by host name. This wraps the
 * whole application, ahead of Nitro's static assets; health checks may address the process
 * by another name.
 */
export default definePlugin((app) => {
	const origin = URL.parse(process.env.BETTER_AUTH_URL ?? "");
	const loopback =
		origin?.protocol === "http:" && loopbackHosts.includes(origin.hostname);
	const next = app.fetch;
	app.fetch = async (request) => {
		const path = new URL(request.url).pathname;
		const headers = securityHeaders(path, origin);
		if (
			loopback &&
			path !== "/live" &&
			path !== "/health" &&
			request.headers.get("host")?.toLowerCase() !== origin?.host
		)
			return secured(
				new Response("Misdirected request", {
					status: 421,
					headers: { "Cache-Control": "no-store" },
				}),
				headers,
			);
		return secured(await next(request), headers);
	};
});
