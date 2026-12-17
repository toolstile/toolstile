import { describe, expect, it } from "vitest";
import { authorizeUpstream } from "../packages/gateway/src/oauth";
import { oauthFixture } from "./helpers";

describe("SDK-managed upstream OAuth", () => {
	it("persists discovery/PKCE, rejects issuer mix-up, refreshes expired tokens and invalidates credentials", async () => {
		const f = oauthFixture();
		expect(
			await authorizeUpstream(f.provider(), {
				serverUrl: f.server,
				fetchFn: f.request,
				forceReauthorization: true,
			}),
		).toBe("REDIRECT");
		expect(f.redirect()?.origin).toBe(f.issuer);
		expect(f.redirect()?.searchParams.get("code_challenge_method")).toBe(
			"S256",
		);

		await expect(
			authorizeUpstream(f.provider(), {
				serverUrl: f.server,
				fetchFn: f.request,
				authorizationCode: "code",
				iss: "https://attacker.example",
			}),
		).rejects.toThrow();
		expect(f.tokenRequests()).toBe(0);

		expect(
			await authorizeUpstream(f.provider(), {
				serverUrl: f.server,
				fetchFn: f.request,
				authorizationCode: "code",
				iss: f.issuer,
			}),
		).toBe("AUTHORIZED");
		expect(f.saved().tokens?.access_token).toBe("fixture-access-1");

		f.expire();
		const runtime = f.provider(false);
		expect(
			await authorizeUpstream(runtime, {
				serverUrl: f.server,
				fetchFn: f.request,
			}),
		).toBe("AUTHORIZED");
		expect(runtime.tokens()?.access_token).toBe("fixture-access-2");
		expect(runtime.tokens()?.refresh_token).toBe("fixture-refresh");
		expect(runtime.tokens({ issuer: "https://other.example" })).toBeUndefined();
		await runtime.invalidateCredentials("tokens");
		expect(runtime.tokens()).toBeUndefined();
	});
});
