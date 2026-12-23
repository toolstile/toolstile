import {
	SdkHttpError,
	SseError,
	UnauthorizedError,
} from "@modelcontextprotocol/client";
import { causes, GatewayStateError, destinationRefusal } from "./network";
import { UpstreamReconnectRequired } from "./oauth";

/**
 * The activity outcome of a connection that could not be used, by what a person has to fix:
 * its address, its sign-in, or the server itself.
 */
export type ConnectionFailure =
	| "address_refused"
	| "sign_in_failed"
	| "upstream_error";

export function connectionFailure(error: unknown): ConnectionFailure {
	const refusal = destinationRefusal(error);
	// An unknown host name is a server that cannot be found, not a refused address.
	if (refusal && refusal.reason !== "unresolved") return "address_refused";
	for (const current of causes(error))
		if (
			current instanceof UpstreamReconnectRequired ||
			current instanceof UnauthorizedError ||
			(current instanceof SdkHttpError && current.status === 401) ||
			(current instanceof SseError && current.code === 401)
		)
			return "sign_in_failed";
	return "upstream_error";
}

/** Whether Toolstile's own data could not be read, whatever the SDK wrapped the failure in. */
export function gatewayStateFailed(error: unknown) {
	for (const current of causes(error))
		if (current instanceof GatewayStateError) return true;
	return false;
}
