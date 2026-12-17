import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import { validatedOAuthFlow } from "../packages/auth/src/oauth";
import {
	accountSocialErrorCallback,
	authFailure,
	callbackAuthFailure,
	readAuthResponse,
} from "../packages/ui/src/AuthFeedback";
import {
	authorizationModeHref,
	oauthQueryWithoutPresentation,
} from "../packages/ui/src/AuthNavigation";

it("preserves signed OAuth continuation, restricts error callbacks, authors safe guidance and handles non-JSON", async () => {
	const secret = "synthetic-auth-entry-test-key-32-characters";
	const raw = `client_id=agent&redirect_uri=http%3a%2f%2f127.0.0.1%3a4321%2f&code_challenge=challenge&state=one%20two&resource=first&resource=second%2Fvalue&exp=${Math.floor(Date.now() / 1000) + 600}`;
	const canonical = new URLSearchParams(raw);
	canonical.sort();
	const signed = `${raw}&sig=${encodeURIComponent(createHmac("sha256", secret).update(canonical.toString()).digest("base64"))}`;
	const href = `https://instance.example/authorize-agent?${signed}&authMode=signin`;
	const key = await validatedOAuthFlow(
		oauthQueryWithoutPresentation(new URL(href).search),
		secret,
	);
	expect(accountSocialErrorCallback(href)).toBeUndefined();
	const fallback = authorizationModeHref(new URL(href), "signup");
	expect(oauthQueryWithoutPresentation(new URL(fallback, href).search)).toBe(
		signed,
	);
	expect(
		await validatedOAuthFlow(
			oauthQueryWithoutPresentation(new URL(fallback, href).search),
			secret,
		),
	).toBe(key);
	await expect(
		validatedOAuthFlow(`${signed}&error=account_not_linked`, secret),
	).rejects.toThrow();

	const cb = new URL(
		accountSocialErrorCallback(
			"https://instance.example/auth/sign-in?returnTo=%2Fapp%2Factivity%3Fq%3Done%2520two&email=a%40example.com&invite=opaque&error=old&unexpected=value",
			"/app/activity",
		) ?? "",
	);
	expect([...cb.searchParams.keys()]).toEqual(["returnTo", "email", "invite"]);

	for (const bad of [
		"invitation: arbitrary",
		"<script>bad</script>",
		"x".repeat(1000),
	])
		expect(callbackAuthFailure(bad, true)).toBe(
			"Provider sign-in did not complete. Try again, or use another sign-in method.",
		);
	expect(callbackAuthFailure("SETUP_ACCOUNT_CREATED", true)).toContain(
		"Your account was created",
	);
	expect(callbackAuthFailure("account_not_linked", true)).toContain(
		"recover your account below",
	);
	expect(callbackAuthFailure("account_not_linked", false)).not.toContain(
		"recover",
	);
	expect(authFailure("INVALID_EMAIL_OR_PASSWORD", "signin")).not.toContain(
		"recover",
	);
	expect(
		authFailure("FAILED_TO_CREATE_USER", "signup", {
			invitationRequired: true,
		}),
	).toContain("Check your invitation token");
	expect(authFailure("FAILED_TO_CREATE_USER", "signup")).not.toContain(
		"invitation token",
	);

	for (const body of ["<!DOCTYPE html><title>502</title>", "{", "null", "[]"])
		expect(await readAuthResponse(new Response(body, { status: 502 }))).toEqual(
			{},
		);
});
