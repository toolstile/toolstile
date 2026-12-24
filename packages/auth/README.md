# Authentication and account recovery

Server-only authentication utilities wrap Better Auth. The HTTP/account contracts below describe the self-hosted application adapter in `apps/web`; the package supplies reusable authentication helpers. Database hooks gate registration and session creation. Provider credentials are encrypted at rest. Social identities are linked explicitly by an authenticated account holder; matching email addresses do not implicitly link accounts.

GitHub sign-in is enabled by `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`; its callback is `<BETTER_AUTH_URL>/api/auth/callback/github`. Google uses `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, with callback `<BETTER_AUTH_URL>/api/auth/callback/google`. Configure only the providers you want to offer. The application passes these credentials through `createAuth({socialProviders})`; the package does not read provider environment variables.

## Invitation and recovery HTTP contracts

The application exposes these endpoints under `/api/auth`. POST requests require an `Origin` header matching `BETTER_AUTH_URL`.

| Endpoint                        | Input                                                                               | Response                                                                                                                 |
| ------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET account-options`           | Invitation cookie, when present                                                     | `{providers, emailRecovery, invitation}`; `invitation` is `null` or `{email: string \| null}`                            |
| `GET accept-invitation/<token>` | Operator-issued link                                                                | Stores an HttpOnly, SameSite=Lax invitation cookie and redirects to `/auth/sign-up`; unavailable links return 400        |
| `POST sign-up/email`            | `{name, password, email?}` with invitation cookie, or `invitationToken` in the body | Better Auth signup response; email-free signup returns a generated `user.email` login identifier that the user must save |
| `POST sign-in/social`           | `{provider, callbackURL, additionalData?: {invitationToken}}`                       | Better Auth authorization URL; an invitation cookie is forwarded into protected OAuth state                              |
| `POST link-social`              | Better Auth `{provider, callbackURL}`, authenticated                                | Links a configured provider to the current account                                                                       |
| `POST recover-account`          | `{identifier, code, password}`                                                      | `{ok:true}` or status 400 with `{message}`                                                                               |
| `POST request-account-recovery` | `{identifier}`                                                                      | Always `{ok:true}`; queues recovery only for an eligible account with a verified email and configured delivery           |

Passwords contain 12–128 characters. Invitations expire and are consumed once. A social registration requires a provider-verified email; an invitation addressed to an email must match that identity. Returning linked social identities need no further invitation.

Recovery codes contain 192 random bits, are stored as digests, and can each be redeemed once. Rotating codes requires a session created in the preceding ten minutes and invalidates previous codes. Recovery changes the password, revokes dashboard sessions and agent bearer/OAuth credentials, and can restore a deletion request before its deadline. It does not restore revoked agent access or bypass suspension. Sign in again after recovery.

## Sign-in limits

`createAuth` turns Better Auth's in-memory rate limits on whatever `NODE_ENV` is. By default they count per path and per address in `X-Forwarded-For`, 3 sign-ins every 10 seconds, so a host must replace that header with an address it trusts. Requests without one share a single count.

A host that cannot always tell its clients apart passes `signInSource(headers)`, returning the connecting address (`peer`) and the address the nearest proxy reported (`client`). Password sign-ins are then counted per account: 3 every 10 seconds for one `client`, and 30 a minute for one `peer` whatever `client` says. The self-hosted application does this (`apps/web/src/server/client-address.ts`). Agents that share an address can then also register 30 times and request 300 tokens a minute together, instead of 5 and 20. Counts are kept per process.

## Changing a password and signing out

`createAccountSecurity` supplies both actions for a signed-in account; `createAccountSecurityRouter` in `@toolstile/api/server` exposes them as the RPC methods `changePassword({currentPassword, newPassword, disconnectAgents?})` and `signOutOtherSessions()`. The host passes:

- `transaction(actor, work)`: a transaction that holds the account's fence exclusively and has checked that the account is active and the session is live.
- `changed(tx, actor, change)`: the host's part of the same transaction. It audits `change.action` (`password-changed` or `sessions-signed-out`), deletes pending emailed or operator-issued reset codes after a password change, and revokes agent access when `change.disconnectAgents` is set. Both actions must count as revoking changes in `sessionIssuance.revokedSince`, so a sign-in that started before the change is refused.
- `attempt(userId)`, optional: counts current-password attempts. The default allows 10 every 10 minutes per account in one process.

Both actions keep the caller's session and end the account's other browser sessions. Command-line sign-ins and agents keep working unless `disconnectAgents` is set. CLI codes that were approved but not used yet always stop working. `endSessions` does this part alone, for a host's own reset. An account without a password is refused; `accountStatus().providers` contains `credential` only for accounts that have one.

## CLI sign-in

`createAuth({cliDevices})` adds Better Auth's device authorization plugin (RFC 8628). It issues codes only to client `toolstile-cli`; they expire after ten minutes and the CLI polls every five seconds. The plugin's own lookup, approval and denial routes are disabled. The self-hosted application serves the approval page at `/auth/device`, which reads `user_code`, `device_name` and `next=setup` from its link. The page first looks the code up (`POST /api/cli/lookup`), which binds a pending code to the signed-in account; only that account can then approve it (`POST /api/cli/approve`) or deny it (`POST /api/cli/deny`). Redeeming an approved code (`POST /api/auth/device/token`) issues an ordinary session, ordered with account recovery and resets like every other sign-in; those changes also deny codes approved but not yet redeemed. Lookups need a signed-in account and are limited per account, ten per ten minutes, misses included, so anonymous traffic cannot use up anyone's quota and short user codes cannot be guessed. Better Auth's in-memory rate limits also apply per client address (its `x-forwarded-for` header), including to code requests. Unredeemed codes and approvals are purged an hour after they expire.

`createCliHttpHandler` serves `/api/cli/*`. Except for `lookup`, `approve` and `deny`, requests carry that session token as `Authorization: Bearer <token>`. Only these routes accept it: the handler re-signs it into a session cookie, so Better Auth's routes and the dashboard API still require a browser cookie. Responses are `Cache-Control: no-store`; failures return `{message}` with the status (400 invalid input or code, 401 not signed in, 403 refused, 404 not found or another account's agent, 408 or 413 for a stalled or oversized body, 429 too many lookups).

| Endpoint               | Input                                                           | Response                                                                                                                                                                                                    |
| ---------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST lookup`          | Browser session cookie, same `Origin`; `{userCode}`             | `{status}` (`pending`, `approved` or `denied`) for a code bound to this account, binding it if it is pending and unbound; 400 for any other code, 429 over the account's limit                              |
| `POST approve`         | Browser session cookie, same `Origin`; `{userCode, deviceName}` | `{device: {id, label}}`: the account's device with that name (any case), or a new one, named in the same transaction that approves a pending code bound to this account; a refused approval changes nothing |
| `POST deny`            | Browser session cookie, same `Origin`; `{userCode}`             | 204 when a pending code bound to this account was denied; 400 otherwise, leaving the code unchanged                                                                                                         |
| `GET account`          | Bearer                                                          | `{email, name, expiresAt, device, mcpUrl, edition, workspaces}`; `device` is the one named at approval, or `null`; the self-hosted application returns `edition: "self-hosted"` and `workspaces: []`        |
| `POST sign-out`        | Bearer                                                          | 204; deletes only this session                                                                                                                                                                              |
| `POST device`          | Bearer; `{label, id?, rename?}`                                 | `{id, label}`: the device `id` while it is the caller's and not revoked (renamed when `rename` is true), otherwise a new device                                                                             |
| `GET agents?deviceId=` | Bearer                                                          | `{agents: [{id, label}]}`: the caller's live agents on that device                                                                                                                                          |
| `POST agents`          | Bearer; `{deviceId, label}`                                     | 201 `{id, label, token}`: a token agent (`ts_`, no expiry) on the caller's device, with no grants; the token is shown once                                                                                  |
| `DELETE agents/<id>`   | Bearer                                                          | 204; revokes the caller's agent                                                                                                                                                                             |

Labels are 1–100 characters after control characters are removed. The self-hosted application ignores `workspaceId`, which clients written for other servers may send.

## Optional email

Configure `SMTP_HOST`, `SMTP_FROM`, and optionally `SMTP_PORT` (default 465), `SMTP_USER`, and `SMTP_PASSWORD`. Port 465 uses TLS; other ports require STARTTLS with normal certificate validation. Without the required configuration, email recovery and verification delivery are disabled.

Signup email verification and recovery messages use an encrypted outbox in the application database. A server maintenance scan retries delivery with backoff and expires pending messages; conditional leases prevent ordinary concurrent duplicate attempts. Delivery is at least once if a process stops after sending but before committing. Recovery emails contain a one-use code valid for 15 minutes, to paste into the recovery form; recovery secrets do not enter application navigation parameters. Requesting another code is throttled to one per account per minute. SMTP integration still requires verification against the operator's configured mail service.

## Account lifecycle and operator controls

`accountStatus`, `rotateRecoveryCodes`, and `deleteAccount` are management RPC methods. Deletion requires `{confirmation:"DELETE"}` and a session created within ten minutes. It immediately revokes sessions and agent credentials. The recovery window defaults to seven days; operators can set 0–365 days through `instanceSettings`/`saveInstanceSettings`. A settings change affects subsequent deletion requests. Server maintenance scans purge expired accounts, owned configuration, credentials and activity; audit records retain action metadata without secrets.

Operators can list account administration fields, invite users, suspend accounts and request deletion of suspended accounts through `operatorUsers`, `inviteUser`, `suspendUser`, and `operatorDeleteUser`. These methods expose no other account's connections, credentials or gateway activity. Emergency reset has no dashboard endpoint.

Whoever runs the server resets a forgotten password with the shipped `reset-password you@example.com` command: see [local operation](../../docs/local-operation.md#forgot-your-password), [containers](../../docs/containers.md#forgotten-password) and [Kubernetes](../../docs/kubernetes.md#install-and-upgrade). It is the emergency reset below with the new password typed on the terminal instead of a code, and it keeps agents connected unless told otherwise.

To hand the account holder a one-use code instead, verify their identity through a trusted channel and run the emergency procedure from `apps/web` in a source checkout, with Node.js 26.13.1 selected:

```sh
vp exec tsx --env-file-if-exists=.env src/server/account-cli.ts emergency-reset USER_ID OPERATOR_ID 'Reason for the verified reset'
```

The command revokes sessions and agent credentials, removes existing sign-in methods and recovery codes, records the operator identity and reason, and prints one recovery code valid for 24 hours. Deliver it only to the verified account holder. Suspended/deleted accounts must first follow their normal administration/recovery process.

An explicit purge scan is also available:

```sh
vp exec tsx --env-file-if-exists=.env src/server/account-cli.ts purge
```

## All-agent grants

`saveAllAgentGrant({from:{connectionId,version},rules})` grants one owned connection to all current and future agents of the same user. `removeAllAgentGrant({from:{connectionId,version}})` removes that grant. `version` is the one the snapshot gave for the rules the edit started from, or null when none were stored; if the stored rules differ by then, the call fails with `CONFLICT` and changes nothing. `saveGrant({from:{agentId,connectionId,version},rules})` works the same way. Snapshots expose these rules in `allAgentGrants`; they are resolved during discovery and each admission, without copying grants into future agent records. A block in either a per-agent rule or an all-agent rule defeats every allow/full-access rule. Changes invalidate active sessions for the affected agents so cached streams cannot keep stale access.

## Upstream refresh coordination

`createUpstreamOAuthService` coordinates refresh by the shared grant identity, including connections that reference the same rotating token family. The database holds encrypted credentials, conditional ownership leases and the durable `refreshPending` marker. No separate `lockPool` or PostgreSQL advisory lock is used.

Reading an access token that is still valid is one `SELECT`: it takes no lease and writes nothing, so parallel calls on one account do not wait for each other. Every read checks the stored connection and its status, so a disconnect or a required sign-in applies to the next request. The lease is taken only when the token has expired, expires within 30 seconds or was rejected by the server. The holder reads the grant again first, so one refresh serves every process that was waiting.

The pending marker is committed before the external token exchange. Successful persistence is fenced by ownership; an interrupted or ambiguous refresh requires reconnection rather than retrying a potentially consumed refresh token. Lease expiry alone never authorizes replay. No database transaction spans the provider request.

What a failed refresh does depends on whether the provider may have used the refresh token:

| Outcome                                                                                                                                             | Result                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Name lookup failed, no connection opened (refused, unreachable or connection timeout), certificate rejected, or address refused by network settings | The request was never sent. The account stays connected, the call fails with "Retry the request later" and the next call refreshes again |
| HTTP 429, or any error response with the OAuth code `temporarily_unavailable`                                                                       | The provider says it did not process the request. Same as above                                                                          |
| Any other 5xx                                                                                                                                       | Sign in again                                                                                                                            |
| Connection lost or timed out after it opened, redirect or unreadable response                                                                       | Sign in again                                                                                                                            |
| Any other error response, such as `invalid_grant`                                                                                                   | Sign in again                                                                                                                            |

A 5xx status alone does not show whether the refresh token was replaced. A 500 can follow a completed rotation, and proxies send 502, 503 and 504 when the server behind them stops answering after it received the request, sometimes with `Retry-After`. Sending a replaced refresh token again can make a provider revoke the whole sign-in. So a 5xx is retried only when its body carries the authorization server's own `temporarily_unavailable` error. On Bun, a server that silently drops connection attempts can end as a plain timeout, which also needs a new sign-in.
