import { randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { ORPCError } from "@orpc/server";
import type { ConnectionStatus } from "@toolstile/database/connection-status";
import type { Pool, PoolClient } from "@toolstile/database/sql";
import {
	transaction as inTransaction,
	type Transaction,
} from "@toolstile/database/transaction";
import {
	authorizeUpstream,
	destinationRefusal,
	fetchWithoutRedirects,
	GatewayStateError,
	gatewayStateFailed,
	OAuthError,
	type UpstreamOAuthData,
	UpstreamOAuthProvider,
	UpstreamReconnectRequired,
	upstreamFailureStatus,
} from "@toolstile/gateway";
import { digest as hash } from "./digest";
import {
	failureReason,
	oauthErrorCode,
	registrationRejected,
	requestNeverSent,
} from "./failure";
import {
	createGrantCoordinator,
	markGrantReconnect,
	readGrant,
} from "./upstream-coordination";

type Owner = {
	userId: string;
	sessionId: string;
};
type Box = {
	encrypt(value: unknown): string;
	decrypt<T>(value: string): T;
};
export interface UpstreamOAuthServiceOptions<Context> {
	pool: Pool;
	box: Box;
	baseURL: string;
	validateDestination(url: URL): Promise<void>;
	fetch?: typeof fetch;
	/**
	 * Trusted operator configuration for the exact upstream HTTPS origin. `required` marks a
	 * provider without dynamic registration; `client` is present once the operator configured one.
	 */
	registeredClient?(origin: string): Promise<
		| {
				required: boolean;
				/** Scopes to request instead of every scope the server lists. */
				scope?: string;
				client?: {
					clientId: string;
					clientSecret?: string;
					issuer?: string;
				};
		  }
		| undefined
	>;
	authorize(
		owner: Owner,
		connectionId: string,
		context: Context,
	): Promise<{
		url: string;
	}>;
	saveContext(
		client: Transaction,
		flowId: string,
		context: Context,
	): Promise<void>;
	loadContext(
		client: Pick<Transaction, "query">,
		flowId: string,
	): Promise<Context>;
}
/** Token-endpoint refusals that no retry can fix: the grant or client must be set up again. */
const permanentOAuthErrors = [
	"invalid_grant",
	"invalid_client",
	"unauthorized_client",
	"access_denied",
	"invalid_token",
	"invalid_scope",
];
/**
 * Whether the provider answered without processing the refresh, so the same refresh token is
 * still good. Only an explicit statement counts: a rate limit, or the authorization server's own
 * `temporarily_unavailable` error. Any other 5xx may come from a proxy after the server behind it
 * replaced the token.
 */
async function refreshNotProcessed(response: Response) {
	if (response.ok) return false;
	return (
		response.status === 429 ||
		(await oauthErrorCode(response)) === "temporarily_unavailable"
	);
}
/** The sign-in is still good. A refused address stays attached, for its advice and activity. */
const retryLater = (cause?: Error) =>
	new Error(
		"MCP authentication is temporarily unavailable. Retry the request later.",
		cause && { cause },
	);
const transaction = <T>(pool: Pool, work: (tx: Transaction) => Promise<T>) =>
	inTransaction(pool, work);
/** Common OAuth mechanics. Application ownership and additional context stay in adapters. */
export function createUpstreamOAuthService<Context>(
	options: UpstreamOAuthServiceOptions<Context>,
) {
	const callbackUrl = `${options.baseURL}/oauth/upstream/callback`;
	const origin = new URL(options.baseURL);
	const clientMetadataUrl =
		origin.protocol === "https:" &&
		!isIP(origin.hostname) &&
		!origin.hostname.endsWith(".local") &&
		!origin.hostname.endsWith(".localhost") &&
		origin.hostname !== "localhost"
			? `${options.baseURL}/oauth/client-metadata.json`
			: undefined;
	const validateRequest = (input: RequestInfo | URL) =>
		options.validateDestination(
			new URL(input instanceof Request ? input.url : String(input)),
		);
	const sendRequest: typeof fetch = async (input, init) => {
		const timeout = AbortSignal.timeout(15000);
		return fetchWithoutRedirects(options.fetch ?? fetch, input, {
			...init,
			signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
		});
	};
	const guardedFetch: typeof fetch = async (input, init) => {
		await validateRequest(input);
		return sendRequest(input, init);
	};
	async function read(
		client: Pick<PoolClient, "query">,
		connectionId: string,
	): Promise<UpstreamOAuthData> {
		const result = await client.query(
			'select g."encryptedData" from connection_oauth c join upstream_oauth_grants g on g.id=c."grantId" where c."connectionId"=$1',
			[connectionId],
		);
		return result.rows[0]
			? options.box.decrypt<UpstreamOAuthData>(result.rows[0].encryptedData)
			: { version: 1 };
	}
	async function replace(
		client: Transaction,
		connectionId: string,
		data: UpstreamOAuthData,
	) {
		const grantId = randomUUID();
		await client.query(
			'insert into upstream_oauth_grants(id,"encryptedData") values($1,$2)',
			[grantId, options.box.encrypt(data)],
		);
		await client.query(
			'insert into connection_oauth("connectionId","grantId") values($1,$2) on conflict ("connectionId") do update set "grantId"=excluded."grantId"',
			[connectionId, grantId],
		);
	}
	/** Stored sign-ins as an agent's request reads them: a database failure is Toolstile's own,
	 * never reported as this connection's sign-in failing. */
	const grantPool: Pick<Pool, "query"> = {
		query: <T>(sql: string, params?: unknown[]) =>
			options.pool.query<T>(sql, params).catch((error: unknown) => {
				throw new GatewayStateError(error);
			}),
	};
	const coordinateGrant = createGrantCoordinator(grantPool);
	/**
	 * Marks the connections still using the grant that failed. A connection with no grant was
	 * never signed in and keeps its status; one signed in again since holds a new grant and is
	 * left alone, so a late failure cannot undo a fresh sign-in.
	 */
	async function needsReconnection(grantId?: string): Promise<never> {
		if (grantId) await markGrantReconnect(grantPool, grantId);
		throw new UpstreamReconnectRequired();
	}
	return {
		metadata() {
			return {
				client_id: `${options.baseURL}/oauth/client-metadata.json`,
				client_name: "Toolstile",
				redirect_uris: [callbackUrl],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			};
		},
		async begin(
			owner: Owner,
			connectionId: string,
			context: Context,
			input: {
				clientId?: string;
				clientSecret?: string;
				confirmAccountReplacement?: boolean;
			} = {},
		) {
			await options.pool.query(
				'delete from upstream_oauth_flows where "expiresAt" < clock_timestamp()',
			);
			const connection = await options.authorize(owner, connectionId, context);
			await options.validateDestination(new URL(connection.url));
			const previous = await read(options.pool, connectionId);
			if (previous.tokens && !input.confirmAccountReplacement)
				throw new Error(
					"Confirm replacement of this account's authentication before reconnecting",
				);
			const data: UpstreamOAuthData = { version: 1, client: previous.client };
			// Read for its scope too, which applies whichever client signs in.
			const operator = await options.registeredClient?.(
				new URL(connection.url).origin,
			);
			const registered = operator?.client;
			if (!data.client && !input.clientId && registered)
				data.client = {
					client_id: registered.clientId,
					...(registered.issuer ? { issuer: registered.issuer } : {}),
					...(registered.clientSecret
						? {
								client_secret: registered.clientSecret,
								token_endpoint_auth_method: "client_secret_post",
							}
						: { token_endpoint_auth_method: "none" }),
				};
			if (input.clientId)
				data.client = {
					client_id: input.clientId,
					...(input.clientSecret
						? {
								client_secret: input.clientSecret,
								token_endpoint_auth_method: "client_secret_post",
							}
						: { token_endpoint_auth_method: "none" }),
				};
			if (!data.client && operator?.required)
				throw new ORPCError("PRECONDITION_FAILED", {
					message:
						"This provider's browser sign-in requires a registered OAuth application. Ask your administrator to configure it, enter your registered client settings, or connect using an access token.",
				});
			const state = randomBytes(32).toString("base64url"),
				id = hash(state);
			await transaction(options.pool, async (client) => {
				await client.query(
					'insert into upstream_oauth_flows(id,"connectionId","userId","sessionId","serverUrl","encryptedData","expiresAt") values($1,$2,$3,$4,$5,$6,$7)',
					[
						id,
						connectionId,
						owner.userId,
						owner.sessionId,
						connection.url,
						options.box.encrypt(data),
						new Date(Date.now() + 600000),
					],
				);
				await options.saveContext(client, id, context);
			});
			let authorizationUrl: string | undefined;
			const provider = new UpstreamOAuthProvider({
				callbackUrl,
				clientMetadataUrl: data.client ? undefined : clientMetadataUrl,
				state,
				data,
				save: async (next) => {
					await options.pool.query(
						'update upstream_oauth_flows set "encryptedData"=$2 where id=$1 and "consumedAt" is null',
						[id, options.box.encrypt(next)],
					);
				},
				redirect: async (url) => {
					await options.validateDestination(url);
					authorizationUrl = url.href;
				},
			});
			try {
				const result = await authorizeUpstream(provider, {
					serverUrl: connection.url,
					fetchFn: guardedFetch,
					forceReauthorization: true,
					...(operator?.scope ? { scope: operator.scope } : {}),
				});
				if (result !== "REDIRECT" || !authorizationUrl)
					throw new Error("No authorization URL returned");
				return { url: authorizationUrl };
			} catch (error) {
				console.warn("MCP sign-in could not start", failureReason(error));
				await options.pool.query(
					'update upstream_oauth_flows set "consumedAt"=clock_timestamp(),"encryptedData"=$2 where id=$1',
					[id, options.box.encrypt({ version: 1 })],
				);
				if (registrationRejected(error))
					throw new ORPCError("PRECONDITION_FAILED", {
						message: `${new URL(connection.url).hostname} doesn't let Toolstile register for sign-in on its own. Register an OAuth app with the provider and enter its client ID and secret under Registered client settings, or connect using an access token.`,
					});
				throw new ORPCError("BAD_GATEWAY", {
					status: upstreamFailureStatus,
					message:
						"Could not start MCP sign-in. Check its OAuth support and registered client settings, or try again if the provider is temporarily unavailable.",
				});
			}
		},
		async finish(owner: Owner, state: string, code?: string, issuer?: string) {
			if (!state || state.length > 256)
				throw new Error("Authorization request is invalid or expired");
			const id = hash(state);
			const { flow, context } = await transaction(
				options.pool,
				async (client) => {
					const result = await client.query<{
						connectionId: string;
						serverUrl: string;
						encryptedData: string;
					}>(
						'select "connectionId","serverUrl","encryptedData" from upstream_oauth_flows where id=$1 and "userId"=$2 and "sessionId"=$3 and "consumedAt" is null and "expiresAt">clock_timestamp() for update',
						[id, owner.userId, owner.sessionId],
					);
					if (!result.rows[0])
						throw new Error("Authorization request is invalid or expired");
					const flow: {
						connectionId: string;
						serverUrl: string;
						encryptedData: string;
					} = result.rows[0];
					const context = await options.loadContext(client, id);
					// The row lock claims the flow: a concurrent callback waits, then finds it
					// consumed. The persisted PKCE verifier is erased in the same transaction.
					await client.query(
						'update upstream_oauth_flows set "consumedAt"=clock_timestamp(),"encryptedData"=$2 where id=$1',
						[id, options.box.encrypt({ version: 1 })],
					);
					return { flow, context };
				},
			);
			if (!code) throw new Error("MCP sign-in was cancelled");
			const connection = await options.authorize(
				owner,
				flow.connectionId,
				context,
			);
			if (connection.url !== flow.serverUrl)
				throw new Error("MCP configuration changed; start sign-in again");
			await options.validateDestination(new URL(connection.url));
			const provider = new UpstreamOAuthProvider({
				callbackUrl,
				state,
				data: options.box.decrypt<UpstreamOAuthData>(flow.encryptedData),
				save: async () => {},
				redirect: async () => {
					throw new UpstreamReconnectRequired();
				},
			});
			try {
				const result = await authorizeUpstream(provider, {
					serverUrl: connection.url,
					fetchFn: guardedFetch,
					authorizationCode: code,
					iss: issuer,
				});
				if (result !== "AUTHORIZED" || !provider.tokens())
					throw new Error("No tokens returned");
				await transaction(options.pool, async (client) => {
					const current = await client.query<{ url: string }>(
						"select url from connections where id=$1",
						[flow.connectionId],
					);
					if (current.rows[0]?.url !== flow.serverUrl)
						throw new Error("MCP configuration changed; reconnect");
					await replace(client, flow.connectionId, provider.snapshot);
					await client.query(
						"update connections set authentication=$2,status=$3 where id=$1",
						[
							flow.connectionId,
							"oauth",
							"authenticated" satisfies ConnectionStatus,
						],
					);
				});
				await options.pool.query(
					'delete from upstream_oauth_grants AS g where not exists (select 1 from connection_oauth c where c."grantId"=g.id)',
				);
				// The dashboard highlights the signed-in connection; its id is not a credential.
				return { connectionId: flow.connectionId, context };
			} catch (error) {
				console.warn("MCP sign-in could not complete", failureReason(error));
				throw new Error(
					"MCP sign-in could not be completed. Start sign-in again.",
				);
			}
		},
		runtimeProvider(connectionId: string, serverUrl: string) {
			let issuedToken: string | undefined;
			/** Opens a stored sign-in; `replace` when its access token must not be used again. */
			function openGrant(
				encryptedData: string,
				status: string | undefined,
				rejected: string | undefined,
			) {
				if (!status || status === "needs reconnection")
					throw new UpstreamReconnectRequired();
				const data = options.box.decrypt<UpstreamOAuthData>(encryptedData);
				if (!data.tokens) throw new UpstreamReconnectRequired();
				return {
					data,
					tokens: data.tokens,
					replace:
						(data.expiresAt !== undefined &&
							data.expiresAt <= Date.now() + 30000) ||
						data.tokens.access_token === rejected,
				};
			}
			function bearer(tokens: UpstreamOAuthData["tokens"]) {
				if (tokens?.token_type.toLowerCase() !== "bearer")
					throw new UpstreamReconnectRequired();
				return tokens.access_token;
			}
			/** The current access token, replaced first when it expired or is the `rejected` one. */
			async function currentToken(rejected?: string) {
				let grantId: string | undefined;
				// Why the refresh can be tried again. Unset once a refresh token may have been used.
				let retryable: { cause?: unknown } | undefined;
				let exchanged = false;
				const refreshFetch =
					(lease: {
						beginRefresh(): Promise<void>;
						cancelRefresh(): void;
					}): typeof fetch =>
					async (input, init) => {
						const method = (
							init?.method ?? (input instanceof Request ? input.method : "GET")
						).toUpperCase();
						const body =
							method === "POST"
								? (init?.body ??
									(input instanceof Request
										? await input.clone().text()
										: undefined))
								: undefined;
						const exchange =
							new URLSearchParams(
								typeof body === "string" || body instanceof URLSearchParams
									? body
									: "",
							).get("grant_type") === "refresh_token";
						if (!exchange)
							try {
								const response = await guardedFetch(input, init);
								if (
									!exchanged &&
									(response.status >= 500 || response.status === 429)
								)
									retryable = {};
								return response;
							} catch (cause) {
								if (!exchanged) retryable = { cause };
								throw cause;
							}
						// Until the marker is stored nothing is sent, so any failure can be retried.
						try {
							await validateRequest(input);
							await lease.beginRefresh();
						} catch (cause) {
							retryable = { cause };
							throw cause;
						}
						exchanged = true;
						retryable = undefined;
						try {
							const response = await sendRequest(input, init);
							if (await refreshNotProcessed(response)) {
								lease.cancelRefresh();
								retryable = {};
							}
							return response;
						} catch (cause) {
							if (requestNeverSent(cause)) {
								lease.cancelRefresh();
								retryable = { cause };
							}
							throw cause;
						}
					};
				try {
					const stored = await readGrant(grantPool, connectionId);
					if (!stored) throw new UpstreamReconnectRequired();
					// A refresh in progress, or one that never finished, is the coordinator's to judge.
					if (!stored.refreshPending) {
						grantId = stored.id;
						const { tokens, replace } = openGrant(
							stored.encryptedData,
							stored.status,
							rejected,
						);
						if (!replace) return bearer(tokens);
						grantId = undefined;
					}
					return await coordinateGrant(connectionId, async (lease) => {
						grantId = lease.grantId;
						const {
							rows: [connection],
						} = await grantPool.query<{ status: string }>(
							"select status from connections where id=$1",
							[connectionId],
						);
						// Another caller may have replaced the token before this one got the lease.
						const { data, tokens, replace } = openGrant(
							lease.encryptedData,
							connection?.status,
							rejected,
						);
						if (!replace) return bearer(tokens);
						if (!tokens.refresh_token) throw new UpstreamReconnectRequired();
						const provider = new UpstreamOAuthProvider({
							callbackUrl,
							state: "",
							data,
							save: async () => {},
							redirect: async () => {
								throw new UpstreamReconnectRequired();
							},
						});
						await authorizeUpstream(provider, {
							serverUrl,
							fetchFn: refreshFetch(lease),
						});
						await lease.persist(options.box.encrypt(provider.snapshot));
						return bearer(provider.tokens());
					});
				} catch (error) {
					if (gatewayStateFailed(error)) throw error;
					// Checked before the error itself: after any failed refresh the SDK starts a new
					// authorization, which ends in UpstreamReconnectRequired here.
					if (retryable) {
						if (gatewayStateFailed(retryable.cause)) throw retryable.cause;
						throw retryLater(destinationRefusal(retryable.cause));
					}
					if (
						error instanceof UpstreamReconnectRequired ||
						(error instanceof OAuthError &&
							permanentOAuthErrors.includes(error.code))
					)
						return needsReconnection(grantId);
					throw retryLater();
				}
			}
			return {
				token: async () => {
					issuedToken = await currentToken();
					return issuedToken;
				},
				onUnauthorized: async () => {
					// Taken now: a parallel request may be given the replacement while this one waits.
					await currentToken(issuedToken);
				},
			};
		},
		async cleanupUnusedGrants() {
			await options.pool.query(
				'delete from upstream_oauth_grants AS g where not exists (select 1 from connection_oauth c where c."grantId"=g.id)',
			);
		},
	};
}
