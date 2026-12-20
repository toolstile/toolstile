import { AgentAuthorization, authorizationModeHref } from "@toolstile/ui";

/** The agent authorization and consent pages differ only by `consent`. */
export function AgentAuthorizationRoute({
	consent,
	authMode,
	push,
}: {
	consent: boolean;
	authMode?: "signin" | "signup";
	push(href: string): void;
}) {
	return (
		<AgentAuthorization
			consent={consent}
			mode={authMode ?? "signin"}
			onModeChange={(mode) =>
				push(authorizationModeHref(window.location, mode))
			}
		/>
	);
}
