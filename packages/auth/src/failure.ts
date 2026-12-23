import {
	causes,
	DestinationError,
	OAuthError,
	RegistrationRejectedError,
	upstreamUnreachable,
} from "@toolstile/gateway";

/** The authorization server refused dynamic client registration (for example an allowlist). */
export function registrationRejected(error: unknown) {
	for (const current of causes(error))
		if (current instanceof RegistrationRejectedError) return true;
	return false;
}

/**
 * A short, loggable failure class. Never the message: provider and fetch errors can quote URLs,
 * codes, state or tokens.
 */
export function failureReason(error: unknown): string {
	for (const current of causes(error)) {
		if (current instanceof DestinationError) return "destination refused";
		if (current instanceof OAuthError)
			return `oauth ${/^[a-z_]{1,64}$/.test(current.code) ? current.code : "error"}`;
	}
	return (
		upstreamUnreachable(error) ??
		(error instanceof Error ? error.name : "unknown")
	);
}
