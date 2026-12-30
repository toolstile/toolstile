# Gateway protocol support

The gateway pins the MCP TypeScript client and server SDKs to **2.3.1**. The
supported HTTP paths are covered by local SDK and loopback HTTP fixtures;
these fixtures do not establish interoperability with native client applications.

- **2026-07-28 Streamable HTTP:** per-request metadata and negotiation,
  tools/prompts/resources, protected MRTR continuations, and
  `subscriptions/listen`. Listen streams bridge modern sources, legacy
  Streamable HTTP sources and explicitly configured HTTP+SSE sources. They
  acknowledge first, stamp the downstream subscription ID, filter notifications,
  and translate resource URIs. Catalog-change filters are acknowledged only when
  a permitted source supports them. Unavailable resource subscriptions are
  rejected before acknowledgement.
- **Legacy Streamable HTTP sessions:** authenticated initialization, GET streams,
  DELETE, resource subscribe/unsubscribe, originating-client interactions, and
  resource updates from either modern or legacy sources. Catalog-change
  forwarding on this path is limited to resource-list changes received through
  an active resource subscription; it does not offer general tool/prompt watches.
- **HTTP+SSE sources:** the representative fixture exercises the endpoint event,
  separate message POSTs, discovery, tool execution, notifications, disconnect and
  explicit reconnection. This is upstream transport support; the gateway does
  not expose a separate downstream HTTP+SSE endpoint or a stdio transport.
- **stdio sources (local commands):** `Upstream.command` with `transport: "stdio"`
  starts a child process per operation (`LocalCommandTransport`) with the plain
  `initialize` handshake. It runs only when `Runtime.validateCommand` allows it;
  without that hook it fails closed. Every outgoing message passes the same
  admission, approval and metering guard as an HTTP request body. At most 8
  children run at once. Once a slot is held, `Runtime.validateCommand` repeats
  the caller's checks, then the owner's role and switch, and starts the child
  under the host's lock for access changes. A slot frees only when its child
  has exited.
  `closeLocalCommands` refuses queued and new starts, then stops them at
  shutdown. Resource subscriptions and list-change watches skip stdio sources.

Modern streams have **no SSE IDs, `Last-Event-ID` replay, or automatic re-listen**,
as specified by [2026-07-28 Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http).
After a source error, permission change or unexpected disconnect, clients must
re-listen and refetch. Closing the response or aborting its request releases
upstream watches. Gateway shutdown sends a completion; revocation discards
queued data and terminates the affected streams.

The session-capacity and replay details below describe the embedded Node gateway. A restart or deployment can interrupt streams; lost legacy sessions return 404 and require initialization again. Uncertain upstream calls are never replayed.

Embedded Node legacy session capacity is process-local: **10,000 total**, **32 per agent** and
**256 per owner/scope** by default, including initializations still pending.
`createMcpGateway` accepts `maxSessions`, `maxSessionsPerAgent` and
`maxSessionsPerOwner` to tune these limits. The principal is `Runtime.sessionKey`;
the final colon-delimited segment identifies the agent and the preceding prefix
identifies its owner/scope. Initialization uses an in-memory token bucket per
agent: **60 tokens**, refilling at **60 per minute** (one per second), configurable
with `sessionInitializationsPerMinute`. Deleting or expiring a session releases
capacity but does not reset its initialization bucket. Idle sessions expire after
30 minutes (`idleMs`). All capacity/rate denials retain HTTP 503 with the body
`Gateway session capacity reached`.

Closing an upstream Streamable HTTP client with a session ID first attempts the
SDK's `terminateSession()` DELETE, bounded to two seconds, then closes the client.
Unsupported DELETE, missing sessions and network failures are tolerated. SSE and
sessionless upstreams close without a DELETE; connection probes use the same cleanup.

Legacy replay uses the SDK event-store interface. History is **process-local and
session-bound**, limited by default to **256 events, 1 MiB and five minutes** per
session. `replayMaxEvents`, `replayMaxBytes` and `replayTtlMs` configure those
bounds. Expired, evicted, foreign and unauthorized cursors return HTTP 409 so the
client can initialize again and refetch. Replay checks current identity, rules
and runtime authorization and only re-delivers messages; it never executes a
tool again. An answer is not replayed if the agent's access changed after its request began. Streams containing server-initiated questions cannot be replayed.
No durable or cross-process replay is provided.

The embedding runtime supplies authentication, destination validation, live
authorization and operation admission/recording. Set `Upstream.identityKey` to a
stable selected-account identity **including its credential/grant revision**;
provider objects cannot be compared for credential changes. The gateway checks
the captured identity, destination, headers and rules before it opens a connection,
then before and after the admission of every request. The check after admission is
the last step before the request is sent (an approved call then spends its approval).
Notifications, answers to a server's question and reconnected event streams are
checked too; the handshake is covered by the check before it. Tool calls, resource
reads, prompt gets and completions also recheck identity/rules and live
authorization after the upstream result, before returning or saving any capture.
These result checks run even when capture is disabled or declines to save.
Subscription and replay maintenance use the same generic runtime hooks. Listen streams are
bounded to 1,024 total, 16 per agent and 128 source watches/resources by default;
the first two limits are configurable with `maxSubscriptionStreams` and
`maxSubscriptionStreamsPerAgent`.

## What one request costs

Every live check reads fresh data; no access decision is cached. A request loads
`connections()` once. A runtime keeps the checks cheap by providing:

- `connection(id)`, which reads one connection instead of all of them.
- `connectionAuthenticates: true`, when `connection(id)` also throws for an agent, device
  or owner that may no longer act. The gateway then leaves out the separate
  `authenticate()`. Set it only when both are answered by the same fresh read.

With both, one tool call runs `authenticate` twice, `connections` once, `connection` four
times, `check` twice, and `admit` and `record` once. Calls that can ask the agent questions
(2026-07-28) add one `connection` and one `check`. A list runs `connection` three times and
`check`, `admit` and `record` once for each connection. `tests/gateway-round-trips.test.ts`
holds these counts, the upstream requests and the self-hosted server's SQL statements.

`src/negotiated.ts` remembers for up to ten minutes which protocol revision a server agreed
on, so the next request skips `server/discover`. The memory is in this process only and
belongs to one agent (`Runtime.sessionKey`), account and credential; a runtime without a
`sessionKey`, a dashboard check and a subscription always ask. A server that refuses the
remembered handshake is asked again before anything else is sent. On 2026-07-28 there is no
handshake: if the server no longer speaks it, that one request fails, is not sent again, and
the next request asks. Every request still opens and ends its own upstream session.

A runtime passed to `inspect()` must include the inspected source in
`connections()`, resolved freshly with the same identity and rules shape as the
descriptor supplied to `inspect()`. A stale descriptor is not a live lookup.

A list request (`tools/list`, `resources/list`, `resources/templates/list`,
`prompts/list`) reads up to six connections at once and leaves out one whose upstream
fails: unreachable, signed out, refused by the destination policy, answering with an
error, or not done within 45 seconds of the list starting (a connection that waited for
its turn gets at least 10, so every further six that never answer add 10 seconds). The result's `_meta["toolstile/unavailable"]` names each
connection left out and a `reason`, never upstream error text:

- `address_refused`: the destination policy refuses its address
- `sign_in_failed`: it needs signing in again, or refused its token
- `upstream_error`: anything else the server did

The same value is recorded as the outcome in Activity. A failure of the runtime hooks
(authentication, access, admission, recording) or a `GatewayStateError` still fails the
whole request, as does access that changed while the list ran. Lists carry the SDK's
default `ttlMs: 0`, so a partial list is not reused from a client's cache.

Actual Claude Code, Codex, Cursor and Claude Desktop acceptance still requires
the corresponding installed clients and authenticated accounts. No native-client
acceptance is claimed by these fixtures.

Upstream JSON-RPC batches are rejected before operation admission or network forwarding. Only transport initialization, discovery negotiation, notifications and session cleanup bypass operation admission; the live identity and destination checks described above still apply (cleanup can only terminate its captured session). Other requests, including `ping` and `logging/setLevel`, pass through admission. The self-hosted runtime denies requests outside its tools/resources/prompts capability model; it does not forward arbitrary maintenance requests or treat them as free operations.

MCP ingress reads at most 2 MiB of actual request bytes within ten seconds before SDK routing or complete JSON parsing, for modern/legacy and new/established requests. Overflow returns HTTP 413; stalled body reads return 408. Declared Content-Length does not bypass the streaming bound. Responses follow the limits below.

## Keeping slow requests connected

Proxies often close a connection that carries no data for a minute or more. Every event stream
the gateway sends therefore carries a comment line (`: keepalive`) every 15 seconds. `keepAliveMs`
in `createMcpGateway` changes the interval; 0 turns it off.

| Request | While it runs silently |
| --- | --- |
| In a session (2025-03-26 to 2025-11-25) | Always an event stream, with comments |
| Without a session, on those revisions | Becomes an event stream after 15 seconds |
| 2026-07-28 | Becomes an event stream after 15 seconds, or at its first progress message |
| 2026-07-28, from a client whose `Accept` leaves out `text/event-stream` | Nothing is sent until the JSON answer, so a proxy can still cut it |

An answer ready within 15 seconds is plain JSON as before. The wait starts only after the request
is parsed, authenticated and given to its method, so a refusal keeps its HTTP status. An error
after that arrives as a JSON-RPC error in the stream. This includes the one error that 2026-07-28
otherwise sends as HTTP 400 while a method runs, a missing client capability (`-32021`).

Comments go only to the client. They are not progress: no time limit restarts, and nothing is
sent to the upstream server. They stop when the request ends or the client disconnects. The
stream asks proxies not to buffer it (`X-Accel-Buffering: no`). A proxy that buffers anyway, or
limits a request's total time, can still cut a slow call.

A host that embeds the gateway must keep what a request needs (its runtime, database and
upstream access) until the response body ends, not only until `handle()` returns, and must pass
the body on unbuffered. It must abort the request's signal or cancel the body when the client
disconnects. An interrupted request can record its outcome shortly after its response ended, so
keep the database open until `close()` has resolved.

`close()` ends every request that is still running and cancels it upstream. A request without a
session, and a 2026-07-28 list or completion, is answered with a JSON-RPC error that says Toolstile
is shutting down. Requests that arrive afterwards get HTTP 503.

`close()` resolves once every interrupted request has recorded its outcome and closed its upstream
connection, also when its client has disconnected or its response has already ended. It is then safe
to close the database. It waits at most 8 seconds: work that ignores the cancellation, such as a
runtime hook that never returns, may still be running after that. Allow for those 8 seconds in your
own shutdown deadline. Calling `close()` again returns the same result. It does not wait for a client
to read its answer, so let the response bodies end before you stop the process. A request sent to
`handleMcp` directly belongs to no gateway: `close()` neither ends it nor waits for it.

## Limits on upstream servers

`src/limits.ts` defines every limit on what an upstream server may take or send. They are the
same for both protocol revisions and are not configurable.

| What | Limit |
| --- | --- |
| Handshake, one list page, a completion or a subscription request | 60 seconds |
| Tool call, prompt or resource read with no progress message | 10 minutes |
| Tool call, prompt or resource read in total | 60 minutes |
| Answering the notice that a request was cancelled | 3 seconds |
| One response, one event-stream message, one local command message, or all pages of one list together | 16 MiB |

A progress message from the server restarts the 10 minutes but never the 60. The gateway asks for
progress on every call and forwards it when the agent asked for it. A call that passes a limit
fails with an error, is cancelled upstream and has its connection closed. The server may still
have finished the action, so check before calling again. Agents have time limits of their own,
often shorter, and need not count [keep-alives](#keeping-slow-requests-connected) as progress.
The time an agent has to answer a server's question (`continuationMs`, 10 minutes) starts at each question and does not count while the call runs.

Bun and Node.js both cut a connection that is silent for five minutes unless told otherwise. The
`fetch` of `createDestinationPolicy` turns that off on Bun and raises it to 11 minutes on Node.js,
so the limits above decide. On Bun a request of your own through that `fetch` therefore ends only
with its signal: always pass one with a time limit. A runtime without a `fetch` uses the global
one, which still cuts a silent call after five minutes.

A connection that is closed for any reason (a limit, a cancelled request, changed access) returns
no more results and sends no new request, even if a sign-in refresh or an answer arrives late.
Only a cancellation notice and the end of its session still go out.

Sizes are counted after decompression, as the bytes arrive. Past the limit the gateway stops
reading, closes the connection and returns an error that names the limit; a list leaves that
connection out. Event streams have no limit on their total size, only on each message. The limit
also covers error responses, sign-in metadata and token responses, because
`fetchWithoutRedirects` applies it to every response it returns.
