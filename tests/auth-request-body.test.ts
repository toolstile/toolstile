import { describe, expect, it, vi } from "vitest";
import { withOAuthRequest } from "../packages/auth/src/oauth";

const url = "http://instance.test/api/auth/oauth2/token";
const large = "a".repeat(1024 * 1024 + 1);

describe("authentication request bodies", () => {
	it.each([
		["POST", "application/x-www-form-urlencoded"],
		["POST", "text/plain"],
		["PUT", "application/json"],
		["PATCH", "application/octet-stream"],
	])(
		"refuses an oversized %s %s body before it is read",
		async (method, type) => {
			const next = vi.fn(async () => new Response("handled"));
			const response = await withOAuthRequest(
				new Request(url, {
					method,
					headers: { "content-type": type },
					body: large,
				}),
				next,
			);
			expect(response.status).toBe(413);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(next).not.toHaveBeenCalled();
		},
	);
	it("passes a bounded body on, readable once more", async () => {
		const next = vi.fn(
			async (request: Request) => new Response(await request.text()),
		);
		const body = "grant_type=authorization_code&code=abc";
		const response = await withOAuthRequest(
			new Request(url, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body,
			}),
			next,
		);
		expect(await response.text()).toBe(body);
	});
	it("leaves requests without a body alone", async () => {
		const request = new Request(url);
		const next = vi.fn(async (received: Request) => {
			expect(received).toBe(request);
			return new Response("ok");
		});
		expect((await withOAuthRequest(request, next)).status).toBe(200);
	});
});
