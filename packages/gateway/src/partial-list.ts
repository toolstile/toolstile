import { randomUUID } from "node:crypto";
import {
	type ConnectionFailure,
	connectionFailure,
	gatewayStateFailed,
} from "./failures";
import type { Operation, Runtime, Upstream } from "./index";
import { accessState, liveConnection, upstreamIdentity } from "./sessions";

/** A connection one list request left out. Never carries upstream error text or an address. */
export interface UnavailableConnection {
	connection: string;
	reason: ConnectionFailure;
}

/** `_meta` for a list that left connections out, so a client can tell "failed" from "removed". */
export function unavailableMeta(connections: UnavailableConnection[]) {
	return connections.length
		? {
				_meta: {
					"toolstile/unavailable": {
						message:
							"These connections could not be used, so what they offer is not listed. Nothing was removed. List again later.",
						connections,
					},
				},
			}
		: {};
}

/**
 * Reads one connection for a list request and tells its own failures from the request's.
 * A failure of the host's hooks (the agent, its access, the database) or of Toolstile's stored
 * data belongs to the request and is thrown; only what the upstream did is reported as `reason`.
 */
export async function readConnection<T>(
	runtime: Runtime,
	upstream: Upstream,
	method: string,
	read: (runtime: Runtime) => Promise<T[]>,
	/** The agent's request; once it is cancelled nothing is left to answer. */
	request?: AbortSignal,
): Promise<{ items: T[]; unavailable?: UnavailableConnection }> {
	const started = Date.now();
	const expected = {
		id: upstream.id,
		identity: upstreamIdentity(upstream),
		rules: accessState(upstream),
	};
	let hostFailed = false;
	/** The latest operation and its recorded outcome; none while its record is still to come. */
	let last: { operation: Operation; outcome?: string } | undefined;
	const recording = new Set<Promise<void>>();
	const host =
		<A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
		async (...args: A) => {
			try {
				return await work.apply(runtime, args);
			} catch (error) {
				hostFailed = true;
				throw error;
			}
		};
	const { authenticate, check, connection, validateCommand } = runtime;
	const watched: Runtime = {
		...runtime,
		connections: host(runtime.connections),
		admit: host(async (operation) => {
			last = { operation };
			await runtime.admit(operation);
		}),
		record: host(async (operation, outcome, durationMs) => {
			last = { operation, outcome };
			const write = runtime.record(operation, outcome, durationMs);
			recording.add(write);
			await write;
		}),
		...(authenticate ? { authenticate: host(authenticate) } : {}),
		...(check ? { check: host(check) } : {}),
		...(connection ? { connection: host(connection) } : {}),
		...(validateCommand
			? {
					async validateCommand(source, start) {
						// A child that cannot start is the connection's failure, not the host's.
						let spawnFailure: { error: unknown } | undefined;
						try {
							await validateCommand.call(
								runtime,
								source,
								start && {
									check: start.check,
									spawn() {
										try {
											start.spawn();
										} catch (error) {
											spawnFailure = { error };
											throw error;
										}
									},
								},
							);
						} catch (error) {
							if (spawnFailure?.error !== error) hostFailed = true;
							throw error;
						}
					},
				}
			: {}),
	};
	try {
		return { items: await read(watched) };
	} catch (error) {
		// A timed-out request is still recording its outcome when the SDK reports the timeout.
		const recorded = await Promise.allSettled(recording);
		if (recorded.some(({ status }) => status === "rejected")) hostFailed = true;
		if (hostFailed || request?.aborted || gatewayStateFailed(error))
			throw error;
		// The agent may have been revoked, or this connection changed, while the upstream failed.
		await liveConnection(
			runtime,
			expected,
			"Upstream authorization changed; reconnect before retrying",
		);
		const reason = connectionFailure(error);
		// Activity shows one row for the failure: the sent request's outcome is corrected (a
		// JSON-RPC error arrives as a forwarded response), or a row is added when nothing was sent.
		if (last?.outcome !== reason)
			await runtime.record(
				last?.operation ?? {
					id: randomUUID(),
					connectionId: upstream.id,
					method,
				},
				reason,
				Date.now() - started,
			);
		return { items: [], unavailable: { connection: upstream.label, reason } };
	}
}
