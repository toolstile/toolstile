import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../apps/web/server/plugins/host";

vi.mock("nitro", () => ({ definePlugin: (value: unknown) => value }));
const original = process.env.BETTER_AUTH_URL;
afterEach(() => {
	process.env.BETTER_AUTH_URL = original;
});
function serve(origin: string, respond: (request: Request) => Response) {
	process.env.BETTER_AUTH_URL = origin;
	const app = { fetch: async (request: Request) => respond(request) };
	plugin(app as unknown as Parameters<typeof plugin>[0]);
	return app.fetch;
}

describe("response security headers", () => {
	it("forbid framing, sniffing and cross-origin referrers on every response", async () => {
		const fetch = serve(
			"https://toolstile.example",
			() => new Response("page"),
		);
		const response = await fetch(new Request("https://toolstile.example/app"));
		expect(Object.fromEntries(response.headers)).toMatchObject({
			"x-frame-options": "DENY",
			"x-content-type-options": "nosniff",
			"referrer-policy": "same-origin",
			"content-security-policy":
				"frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
			"strict-transport-security": "max-age=31536000",
		});
	});
	it.each(["/authorize-agent", "/consent-agent"])(
		"send no referrer from %s, whose address is a signed request",
		async (path) => {
			const fetch = serve("https://toolstile.example", () => new Response());
			const response = await fetch(
				new Request(`https://toolstile.example${path}?sig=secret`),
			);
			expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		},
	);
	it("keep a response's own policy, such as a connector logo's", async () => {
		const own = "default-src 'none'; sandbox";
		const fetch = serve(
			"https://toolstile.example",
			() =>
				new Response("<svg/>", { headers: { "Content-Security-Policy": own } }),
		);
		const response = await fetch(
			new Request("https://toolstile.example/connector-logos/x.svg"),
		);
		expect(response.headers.get("content-security-policy")).toBe(own);
		expect(response.headers.get("x-frame-options")).toBe("DENY");
	});
	it("add headers to responses whose headers are immutable", async () => {
		const fetch = serve("https://toolstile.example", () =>
			Response.redirect("https://toolstile.example/auth", 302),
		);
		const response = await fetch(new Request("https://toolstile.example/"));
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe(
			"https://toolstile.example/auth",
		);
		expect(response.headers.get("x-frame-options")).toBe("DENY");
	});
	it("send no HSTS on a plain HTTP loopback origin and still refuse other hosts", async () => {
		const fetch = serve("http://127.0.0.1:4310", () => new Response("page"));
		const own = await fetch(
			new Request("http://127.0.0.1:4310/app", {
				headers: { host: "127.0.0.1:4310" },
			}),
		);
		expect(own.status).toBe(200);
		expect(own.headers.get("strict-transport-security")).toBeNull();
		const rebound = await fetch(
			new Request("http://127.0.0.1:4310/app", {
				headers: { host: "attacker.example" },
			}),
		);
		expect(rebound.status).toBe(421);
		expect(rebound.headers.get("x-frame-options")).toBe("DENY");
	});
});
