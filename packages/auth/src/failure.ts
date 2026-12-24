import {
	causes,
	DestinationError,
	GatewayStateError,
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

/**
 * Failures raised before a request is written: name lookup, opening the connection and checking
 * the certificate. A reset, a closed socket or a plain timeout is not one of them.
 */
const unsentCodes = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"UND_ERR_CONNECT_TIMEOUT",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** Whether a failed request certainly never reached the server. False when that is unknown. */
export function requestNeverSent(error: unknown): boolean {
	for (const current of causes(error)) {
		if (
			current instanceof DestinationError ||
			current instanceof GatewayStateError
		)
			return true;
		// Several addresses were tried: each of them must have failed before sending.
		if (current instanceof AggregateError)
			return (
				current.errors.length > 0 && current.errors.every(requestNeverSent)
			);
		const { code, syscall } = current as { code?: unknown; syscall?: unknown };
		if (
			(typeof code === "string" && unsentCodes.has(code)) ||
			syscall === "connect" ||
			syscall === "getaddrinfo"
		)
			return true;
	}
	return false;
}

/** The OAuth error code in a JSON error response, leaving the response readable. */
export async function oauthErrorCode(response: Response) {
	const body: unknown = await response
		.clone()
		.json()
		.catch(() => undefined);
	return body && typeof body === "object" && "error" in body
		? body.error
		: undefined;
}
