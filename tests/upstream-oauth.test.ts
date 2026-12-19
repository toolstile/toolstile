import { describe, expect, it } from "vitest";
import {
	authorizeUpstream,
	withOfflineAccess,
} from "../packages/gateway/src/oauth";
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

describe("offline access", () => {
	it("asks providers that need it for a refresh token, keeping parameters already set", () => {
		const dropbox = withOfflineAccess(
			new URL("https://www.dropbox.com/oauth2/authorize?client_id=c&state=s"),
		);
		expect(dropbox.searchParams.get("token_access_type")).toBe("offline");
		expect(dropbox.searchParams.get("state")).toBe("s");
		const google = withOfflineAccess(
			new URL(
				"https://accounts.google.com/o/oauth2/v2/auth?client_id=c&prompt=select_account",
			),
		);
		expect(google.searchParams.get("access_type")).toBe("offline");
		expect(google.searchParams.get("prompt")).toBe("select_account");
		const other = new URL("https://auth.example/authorize?client_id=c");
		expect(withOfflineAccess(other).href).toBe(other.href);
	});
});
