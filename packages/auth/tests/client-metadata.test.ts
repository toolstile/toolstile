import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/client-metadata";
import { agentOAuthPlugins } from "../src/oauth";

vi.mock("../src/client-metadata", () => ({
	fetchClientMetadataResource: vi.fn(),
}));
const fetchMetadata = vi.mocked(fetchClientMetadataResource);

const origin = "https://toolstile.invalid";
const clientId = "https://agent.example.com/client.json";
const redirectUri = "http://127.0.0.1:49150/callback";
const metadata = () =>
	Response.json({
		client_id: clientId,
		client_name: "Agent",
		redirect_uris: [redirectUri],
		token_endpoint_auth_method: "none",
	});

function authorizeRequests() {
	const models = [
		"user",
		"session",
		"account",
		"verification",
		"jwks",
		"oauthClient",
		"oauthResource",
		"oauthClientResource",
	];
	const auth = betterAuth({
		baseURL: origin,
		secret: "client-metadata-fixture-0123456789abcdef",
		database: memoryAdapter(
			Object.fromEntries(models.map((model) => [model, []])),
		),
		plugins: agentOAuthPlugins({
			resource: `${origin}/mcp`,
			selection: async () => undefined,
			validateAuthorization: async () => {},
		}),
	});
	const query = new URLSearchParams({
		client_id: clientId,
		redirect_uri: redirectUri,
		response_type: "code",
		code_challenge: "a".repeat(43),
		code_challenge_method: "S256",
		scope: "mcp:access",
	});
	/** Where the authorization endpoint sends the browser. */
	return async () => {
		const response = await auth.handler(
			new Request(`${origin}/api/auth/oauth2/authorize?${query}`, {
				headers: { Accept: "text/html" },
			}),
		);
		return new URL(response.headers.get("location") ?? "", origin);
	};
}

afterEach(() => {
	vi.useRealTimers();
});

it("answers a later request for a client whose earlier metadata fetch never settled", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const authorize = authorizeRequests();
	fetchMetadata.mockImplementationOnce(() => new Promise(() => {}));
	void authorize();
	await vi.advanceTimersByTimeAsync(30_000);

	fetchMetadata.mockImplementation(async () => metadata());
	const location = authorize();
	await vi.advanceTimersByTimeAsync(30_000);
	expect((await location).pathname).toBe("/authorize-agent");
	expect(fetchMetadata).toHaveBeenCalledTimes(2);
});
