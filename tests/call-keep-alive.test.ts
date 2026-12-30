import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createMcpGateway,
	emptyRules,
	handleMcp,
	type Runtime,
} from "../packages/gateway/src/index";

const minute = 60_000;
const modern = "2026-07-28";
const both = "application/json, text/event-stream";
const comment = ": keepalive\n\n";
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
	vi.useFakeTimers({
		toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
	});
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
});

type Message = {
	id?: number;
	method?: string;
	params?: { name?: string; _meta?: { progressToken?: number } };
};
type Call = {
	message: Message;
	/** Aborts when the gateway gives the upstream request up. */
	signal?: AbortSignal | null;
	answer(response: Response): void;
	finish(text?: string): void;
};

/** An agent's view of a gateway whose one upstream server answers `held` requests by hand. */
function setup(
	options: Parameters<typeof createMcpGateway>[0] = {},
	overrides: Partial<Runtime> = {},
	held = "tools/call",
) {
	const calls: Call[] = [];
	const sent: string[] = [];
	const outcomes: string[] = [];
	const upstream = async (_input: unknown, init?: RequestInit) => {
		if (init?.method !== "POST") return new Response(null, { status: 405 });
		const message = JSON.parse(
			await new Response(init.body as BodyInit).text(),
		) as Message;
		sent.push(String(message.method));
		if (message.id === undefined) return new Response(null, { status: 202 });
		const reply = (value: object) =>
			Response.json({ jsonrpc: "2.0", id: message.id, ...value });
		if (message.method === "initialize")
			return reply({
				result: {
					protocolVersion: "2025-11-25",
					capabilities: { tools: {}, prompts: {}, completions: {} },
					serverInfo: { name: "slow", version: "1" },
				},
			});
		if (message.method !== held)
			return reply({ error: { code: -32601, message: "Method not found" } });
		return new Promise<Response>((resolve, reject) => {
			init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			calls.push({
				message,
				signal: init.signal,
				answer: resolve,
				finish: (text = "done") =>
					resolve(reply({ result: { content: [{ type: "text", text }] } })),
			});
		});
	};
	const runtime: Runtime = {
		sessionKey: "owner:agent",
		connections: async () => [
			{
				id: "a",
				namespace: "slow",
				label: "Slow",
				url: "https://slow.example/mcp",
				transport: "http",
				headers: {},
				rules: [{ ...emptyRules(), full: true }],
			},
		],
		admit: async () => {},
		record: async (operation, outcome) => {
			outcomes.push(`${operation.method} ${outcome}`);
		},
		validateDestination: async () => {},
		fetch: upstream as typeof fetch,
		...overrides,
	};
	const gateway = createMcpGateway({ sweep: false, ...options });
	cleanups.push(() => gateway.close());

	function request(
		revision: string,
		body: unknown,
		headers: Record<string, string> = {},
		signal?: AbortSignal,
	) {
		const { method, params } = body as { method?: string; params?: Message };
		return new Request("https://gateway/mcp", {
			method: "POST",
			signal,
			headers: {
				"content-type": "application/json",
				accept: both,
				"mcp-protocol-version": revision,
				...(revision === modern && method
					? {
							"mcp-method": method,
							"mcp-name": String((params as { name?: string })?.name),
						}
					: {}),
				...headers,
			},
			body: JSON.stringify(body),
		});
	}
	const send = (...args: Parameters<typeof request>) =>
		gateway.handle(request(...args), runtime);
	return { calls, sent, outcomes, runtime, gateway, request, send };
}
function toolCall(
	revision: string,
	{ id = 7, meta = {} }: { id?: number; meta?: object } = {},
) {
	return {
		jsonrpc: "2.0",
		id,
		method: "tools/call",
		params: {
			name: "slow__work",
			arguments: {},
			_meta: {
				...meta,
				...(revision === modern
					? {
							"io.modelcontextprotocol/protocolVersion": modern,
							"io.modelcontextprotocol/clientCapabilities": {},
							"io.modelcontextprotocol/clientInfo": {
								name: "agent",
								version: "1",
							},
						}
					: {}),
			},
		},
	};
}
/** Opens a session on a revision that has them and returns its headers. */
async function openSession(s: ReturnType<typeof setup>, revision: string) {
	const response = await s.send(revision, {
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: revision,
			capabilities: {},
			clientInfo: { name: "agent", version: "1" },
		},
	});
	await response.text();
	return { "mcp-session-id": response.headers.get("mcp-session-id") ?? "" };
}
/** Lets everything that waits on no timer finish. */
async function settle() {
	for (let turn = 0; turn < 20; turn++) {
		await vi.advanceTimersByTimeAsync(0);
		await new Promise((resolve) => setImmediate(resolve));
	}
}
/** Collects a response, and each piece of its body, as they arrive. */
function collect(pending: Promise<Response>) {
	const seen = { chunks: [] as string[], ended: false, failed: false } as {
		response?: Response;
		reader?: ReadableStreamDefaultReader<Uint8Array>;
		chunks: string[];
		ended: boolean;
		failed: boolean;
	};
	void (async () => {
		const response = await pending;
		seen.response = response;
		if (response.body) {
			seen.reader = response.body.getReader();
			const decoder = new TextDecoder();
			for (;;) {
				const { done, value } = await seen.reader.read();
				if (done) break;
				seen.chunks.push(decoder.decode(value, { stream: true }));
			}
		}
		seen.ended = true;
	})().catch(() => {
		seen.failed = true;
	});
	return seen;
}
/** The JSON-RPC messages in an event stream, without its comments. */
const messages = (chunks: string[]) =>
	chunks
		.join("")
		.split("\n\n")
		.flatMap((event) => {
			const data = event.split("\n").find((line) => line.startsWith("data: "));
			return data && data !== "data: " ? [JSON.parse(data.slice(6))] : [];
		});
const comments = (chunks: string[]) =>
	chunks.join("").split(comment).length - 1;

describe("a tool call that stays silent", () => {
	it.each([
		["2025-03-26", true],
		["2025-06-18", true],
		["2025-11-25", true],
		["2025-03-26", false],
		["2025-06-18", false],
		["2025-11-25", false],
		[modern, false],
	])(
		"sends the client a comment every 15 seconds on %s (in a session: %s)",
		async (revision, session) => {
			const s = setup();
			const headers = session ? await openSession(s, revision) : {};
			const seen = collect(s.send(revision, toolCall(revision), headers));
			for (let count = 1; count <= 9; count++) {
				await vi.advanceTimersByTimeAsync(15_000);
				expect(comments(seen.chunks)).toBe(count);
			}
			expect(seen.response?.status).toBe(200);
			expect(seen.response?.headers.get("content-type")).toBe(
				"text/event-stream",
			);
			expect(seen.response?.headers.get("x-accel-buffering")).toBe("no");
			expect(seen.response?.headers.get("cache-control")).toBe(
				"no-cache, no-transform",
			);
			expect(seen.response?.headers.has("connection")).toBe(false);
			expect(messages(seen.chunks)).toEqual([]);

			s.calls[0]?.finish();
			await settle();
			expect(seen.ended).toBe(true);
			expect(messages(seen.chunks)).toMatchObject([
				{ id: 7, result: { content: [{ type: "text", text: "done" }] } },
			]);
			// Nothing but the call itself went upstream, and it counted once.
			expect(s.sent.filter((method) => method === "tools/call")).toHaveLength(
				1,
			);
			expect(s.sent).not.toContain("ping");
			expect(s.outcomes).toEqual(["tools/call forwarded"]);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it.each(["2025-11-25", modern])(
		"answers in plain JSON on %s when the call is done in time",
		async (revision) => {
			const s = setup();
			const seen = collect(s.send(revision, toolCall(revision)));
			await vi.advanceTimersByTimeAsync(14_999);
			expect(seen.response).toBeUndefined();
			s.calls[0]?.finish();
			await settle();
			expect(seen.response?.status).toBe(200);
			expect(seen.response?.headers.get("content-type")).toBe(
				"application/json",
			);
			expect(JSON.parse(seen.chunks.join(""))).toMatchObject({
				id: 7,
				result: { content: [{ type: "text", text: "done" }] },
			});
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it.each(["application/json", "*/*", "text/event-stream;q=0"])(
		"waits for the JSON answer when the client accepts only %s",
		async (accept) => {
			const s = setup();
			const seen = collect(s.send(modern, toolCall(modern), { accept }));
			await vi.advanceTimersByTimeAsync(5 * minute);
			expect(seen.response).toBeUndefined();
			s.calls[0]?.finish();
			await settle();
			expect(seen.response?.headers.get("content-type")).toBe(
				"application/json",
			);
		},
	);

	it("uses the interval a host sets, and none when it is 0", async () => {
		const quick = setup({ keepAliveMs: 1_000 });
		const seen = collect(quick.send(modern, toolCall(modern)));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(comments(seen.chunks)).toBe(5);
		quick.calls[0]?.finish();

		const off = setup({ keepAliveMs: 0 });
		const silent = collect(off.send(modern, toolCall(modern)));
		await vi.advanceTimersByTimeAsync(5 * minute);
		expect(silent.response).toBeUndefined();
		off.calls[0]?.finish();
		await settle();
		expect(silent.response?.headers.get("content-type")).toBe(
			"application/json",
		);
	});

	it("keeps a stateless request alive", async () => {
		const s = setup();
		const seen = collect(
			handleMcp(s.request("2025-11-25", toolCall("2025-11-25")), s.runtime),
		);
		await vi.advanceTimersByTimeAsync(minute);
		expect(comments(seen.chunks)).toBe(4);
		s.calls[0]?.finish();
		await settle();
		expect(messages(seen.chunks)).toMatchObject([{ id: 7 }]);
	});

	it("sends each answer of a batch as its own event", async () => {
		const s = setup();
		const revision = "2025-03-26";
		const seen = collect(
			s.send(revision, [
				toolCall(revision, { id: 1 }),
				toolCall(revision, { id: 2 }),
			]),
		);
		await vi.advanceTimersByTimeAsync(minute);
		for (const call of s.calls) call.finish();
		await settle();
		expect(messages(seen.chunks).map(({ id }) => id)).toEqual([1, 2]);
		expect(seen.ended).toBe(true);
	});

	it("carries a large answer unchanged", async () => {
		const s = setup();
		const seen = collect(s.send(modern, toolCall(modern)));
		await vi.advanceTimersByTimeAsync(minute);
		const text = "line\n\n: é".repeat(200_000);
		s.calls[0]?.finish(text);
		await vi.waitFor(() => expect(seen.ended).toBe(true));
		expect(messages(seen.chunks)[0].result.content[0].text).toBe(text);
	});

	it("passes on progress that starts after the first comments", async () => {
		const s = setup();
		const seen = collect(
			s.send(modern, toolCall(modern, { meta: { progressToken: 5 } })),
		);
		await vi.advanceTimersByTimeAsync(minute);
		let push = (_value: object) => {};
		let end = () => {};
		s.calls[0]?.answer(
			new Response(
				new ReadableStream({
					start(controller) {
						push = (value) =>
							controller.enqueue(
								new TextEncoder().encode(
									`data: ${JSON.stringify({ jsonrpc: "2.0", ...value })}\n\n`,
								),
							);
						end = () => controller.close();
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
		);
		const { message } = s.calls[0] as Call;
		push({
			method: "notifications/progress",
			params: {
				progressToken: message.params?._meta?.progressToken,
				progress: 1,
			},
		});
		await settle();
		expect(messages(seen.chunks)).toMatchObject([
			{
				method: "notifications/progress",
				params: { progressToken: 5, progress: 1 },
			},
		]);
		// Silent again: still one comment every 15 seconds, not two.
		const before = comments(seen.chunks);
		await vi.advanceTimersByTimeAsync(minute);
		expect(comments(seen.chunks)).toBe(before + 4);
		push({ id: message.id, result: { content: [] } });
		end();
		await settle();
		expect(messages(seen.chunks).at(-1)).toMatchObject({ id: 7, result: {} });
		expect(seen.ended).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("what keep-alives leave alone", () => {
	it.each(["2025-11-25", modern])(
		"still ends a silent call after 10 minutes on %s",
		async (revision) => {
			const s = setup();
			const seen = collect(s.send(revision, toolCall(revision)));
			await vi.advanceTimersByTimeAsync(10 * minute - 1);
			expect(s.calls[0]?.signal?.aborted).toBe(false);
			expect(seen.ended).toBe(false);
			await vi.advanceTimersByTimeAsync(5_000);
			await settle();
			expect(s.calls[0]?.signal?.aborted).toBe(true);
			expect(messages(seen.chunks)).toMatchObject([
				{ id: 7, error: { message: expect.stringContaining("timed out") } },
			]);
			expect(seen.ended).toBe(true);
			expect(s.outcomes).toEqual(["tools/call upstream_error"]);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it("keeps the HTTP status of a request that is refused", async () => {
		const s = setup();
		const unknown = {
			...toolCall(modern),
			method: "tools/unknown",
		};
		expect((await s.send(modern, unknown)).status).toBe(404);
		expect(
			(await s.send(modern, toolCall(modern), { "mcp-name": "other" })).status,
		).toBe(400);
		expect(
			(
				await s.send("2025-11-25", toolCall("2025-11-25"), {
					accept: "text/html",
				})
			).status,
		).toBe(406);
		expect(
			(
				await s.send("2025-11-25", toolCall("2025-11-25"), {
					"mcp-session-id": "gone",
				})
			).status,
		).toBe(404);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["2025-11-25", modern])(
		"does not open a stream on %s while access is still being checked",
		async (revision) => {
			let checks = 0;
			const s = setup(
				{},
				{
					// The first check is the request's own; the second guards its work.
					authenticate: async () => {
						if (++checks < 2) return;
						await new Promise((resolve) => setTimeout(resolve, minute));
						throw new Error("Agent access revoked");
					},
				},
			);
			const seen = collect(s.send(revision, toolCall(revision)));
			await vi.advanceTimersByTimeAsync(minute - 1);
			expect(seen.response).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(seen.response?.headers.get("content-type")).toBe(
				"application/json",
			);
			expect(s.calls).toHaveLength(0);
			expect(vi.getTimerCount()).toBe(0);
		},
	);
});

describe("a client that goes away or does not read", () => {
	it.each([
		["closes the stream", "2026-07-28", true],
		["aborts the request", "2026-07-28", true],
		// Before 2026-07-28 a disconnect does not cancel the request.
		["closes the stream", "2025-11-25", false],
		["aborts the request", "2025-11-25", false],
	])("%s on %s (cancels the call: %s)", async (how, revision, cancels) => {
		const s = setup();
		const client = new AbortController();
		const seen = collect(
			s.send(revision, toolCall(revision), {}, client.signal),
		);
		await vi.advanceTimersByTimeAsync(minute);
		expect(comments(seen.chunks)).toBe(4);
		if (how === "aborts the request") client.abort();
		else await seen.reader?.cancel();
		await vi.advanceTimersByTimeAsync(5_000);
		await settle();
		expect(seen.ended).toBe(true);
		expect(s.calls[0]?.signal?.aborted).toBe(cancels);
		if (!cancels) s.calls[0]?.finish();
		await vi.advanceTimersByTimeAsync(minute);
		expect(comments(seen.chunks)).toBe(4);
		expect(s.outcomes).toEqual([
			cancels ? "tools/call upstream_error" : "tools/call forwarded",
		]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("cancels the call when the client leaves before the first comment", async () => {
		const s = setup();
		const client = new AbortController();
		const seen = collect(s.send(modern, toolCall(modern), {}, client.signal));
		await vi.advanceTimersByTimeAsync(10_000);
		client.abort();
		await vi.advanceTimersByTimeAsync(minute);
		expect(s.calls[0]?.signal?.aborted).toBe(true);
		expect(seen.chunks).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("cancels a call that reported progress after the first comments", async () => {
		const s = setup();
		const seen = collect(
			s.send(modern, toolCall(modern, { meta: { progressToken: 5 } })),
		);
		await vi.advanceTimersByTimeAsync(minute);
		const { message, signal, answer } = s.calls[0] as Call;
		answer(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: message.params?._meta?.progressToken, progress: 1 } })}\n\n`,
							),
						);
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
		);
		await settle();
		expect(messages(seen.chunks)).toHaveLength(1);
		await seen.reader?.cancel();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(signal?.aborted).toBe(true);
		expect(s.gateway.pendingContinuations).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("cancels a call whose progress a client never read", async () => {
		const s = setup();
		let response: Response | undefined;
		void s
			.send(modern, toolCall(modern, { meta: { progressToken: 5 } }))
			.then((value) => {
				response = value;
			});
		await vi.advanceTimersByTimeAsync(minute);
		const { message, signal, answer } = s.calls[0] as Call;
		let report = (_progress: number) => {};
		answer(
			new Response(
				new ReadableStream({
					start(controller) {
						report = (progress) =>
							controller.enqueue(
								new TextEncoder().encode(
									`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: message.params?._meta?.progressToken, progress } })}\n\n`,
								),
							);
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
		);
		for (let progress = 1; progress <= 20; progress++) {
			report(progress);
			await vi.advanceTimersByTimeAsync(1_000);
		}
		await settle();
		expect(signal?.aborted).toBe(false);
		await response?.body?.cancel();
		await vi.advanceTimersByTimeAsync(5_000);
		await settle();
		expect(signal?.aborted).toBe(true);
		expect(s.outcomes).toEqual(["tools/call upstream_error"]);
		expect(s.gateway.pendingContinuations).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("queues one comment, not one every 15 seconds, for a client that does not read", async () => {
		const s = setup();
		let response: Response | undefined;
		void s.send(modern, toolCall(modern)).then((value) => {
			response = value;
		});
		await vi.advanceTimersByTimeAsync(9 * minute);
		s.calls[0]?.finish();
		await settle();
		// The call is over, so its timers are too, although nothing was read.
		expect(vi.getTimerCount()).toBe(0);
		const text = (await response?.text()) ?? "";
		expect(comments([text])).toBe(1);
		expect(messages([text])).toMatchObject([{ id: 7 }]);
	});
});

describe("closing the gateway", () => {
	const envelope = toolCall(modern).params._meta;
	const list = (revision: string) => ({
		jsonrpc: "2.0",
		id: 7,
		method: "tools/list",
		params: revision === modern ? { _meta: envelope } : {},
	});
	const completion = (revision: string) => ({
		jsonrpc: "2.0",
		id: 7,
		method: "completion/complete",
		params: {
			ref: { type: "ref/prompt", name: "slow__work" },
			argument: { name: "topic", value: "a" },
			...(revision === modern ? { _meta: envelope } : {}),
		},
	});
	const work = {
		"tools/call": toolCall,
		"tools/list": list,
		"completion/complete": completion,
	};

	it.each([
		["2025-03-26", "tools/call"],
		["2025-11-25", "tools/call"],
		["2025-11-25", "tools/list"],
		["2025-11-25", "completion/complete"],
		[modern, "tools/list"],
		[modern, "completion/complete"],
	] as const)(
		"ends a request without a session on %s: %s",
		async (revision, method) => {
			// Before the first comment, and once the answer is an event stream.
			for (const waited of [1_000, 20_000]) {
				const s = setup({}, {}, method);
				const seen = collect(s.send(revision, work[method](revision)));
				await vi.advanceTimersByTimeAsync(waited);
				expect(s.calls).toHaveLength(1);
				expect(s.calls[0]?.signal?.aborted).toBe(false);
				await s.gateway.close();
				await settle();
				expect(s.calls[0]?.signal?.aborted).toBe(true);
				expect(seen.ended).toBe(true);
				const answers =
					waited > 15_000
						? messages(seen.chunks)
						: [JSON.parse(seen.chunks.join(""))];
				expect(answers).toMatchObject([
					{
						id: 7,
						error: { message: expect.stringContaining("shutting down") },
					},
				]);
				expect(s.outcomes).toEqual([`${method} upstream_error`]);
				expect(vi.getTimerCount()).toBe(0);
			}
		},
	);

	it("ends every call of a batch", async () => {
		const s = setup();
		const revision = "2025-03-26";
		const seen = collect(
			s.send(revision, [
				toolCall(revision, { id: 1 }),
				toolCall(revision, { id: 2 }),
			]),
		);
		await vi.advanceTimersByTimeAsync(minute);
		await s.gateway.close();
		await settle();
		expect(s.calls.map(({ signal }) => signal?.aborted)).toEqual([true, true]);
		expect(messages(seen.chunks)).toMatchObject([
			{ id: 1, error: {} },
			{ id: 2, error: {} },
		]);
	});

	it.each(["2025-11-25", modern])(
		"sends nothing upstream on %s for a request it was still checking",
		async (revision) => {
			let checks = 0;
			const s = setup(
				{},
				{
					authenticate: async () => {
						// The first check is the request's own; the second guards its work.
						if (++checks === 2)
							await new Promise((resolve) => setTimeout(resolve, 1_000));
					},
				},
			);
			const seen = collect(s.send(revision, toolCall(revision)));
			await settle();
			const closed = s.gateway.close();
			await vi.advanceTimersByTimeAsync(1_000);
			await closed;
			await settle();
			expect(s.sent).toEqual([]);
			expect(JSON.parse(seen.chunks.join(""))).toMatchObject({
				id: 7,
				error: { message: expect.stringContaining("shutting down") },
			});
		},
	);

	/** Closes the gateway and tells which outcomes were recorded by the time it had closed. */
	function close(s: ReturnType<typeof setup>) {
		const seen: { recorded?: string[] } = {};
		void s.gateway.close().then(() => {
			seen.recorded = [...s.outcomes];
		});
		return seen;
	}
	/** A host whose database takes a second to record an outcome. */
	function slowToRecord(method: keyof typeof work) {
		const s = setup(
			{},
			{
				record: async (operation, outcome) => {
					await new Promise((resolve) => setTimeout(resolve, 1_000));
					s.outcomes.push(`${operation.method} ${outcome}`);
				},
			},
			method,
		);
		return s;
	}
	it.each([
		["a call whose client has gone", "2025-11-25", "tools/call", "gone"],
		["a call that can ask questions", modern, "tools/call", "waiting"],
		["a call in a session", "2025-11-25", "tools/call", "session"],
		["a list", "2025-11-25", "tools/list", "waiting"],
		["a list", modern, "tools/list", "waiting"],
		["a list in a session", "2025-11-25", "tools/list", "session"],
	] as const)(
		"waits until the outcome is recorded: %s, on %s",
		async (_name, revision, method, client) => {
			const s = slowToRecord(method);
			const headers =
				client === "session" ? await openSession(s, revision) : {};
			const connection = new AbortController();
			const seen = collect(
				s.send(revision, work[method](revision), headers, connection.signal),
			);
			await vi.advanceTimersByTimeAsync(20_000);
			expect(s.calls).toHaveLength(1);
			if (client === "gone") connection.abort();
			await settle();
			expect(s.calls[0]?.signal?.aborted).toBe(false);

			const closed = close(s);
			await settle();
			expect(s.calls[0]?.signal?.aborted).toBe(true);
			expect(closed.recorded).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1_000);
			await settle();
			expect(closed.recorded).toEqual([`${method} upstream_error`]);
			expect(seen.ended).toBe(true);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it.each(["2025-11-25", modern])(
		"does not wait longer than 8 seconds for a call that never ends on %s",
		async (revision) => {
			const s = setup({}, { record: () => new Promise(() => {}) });
			collect(s.send(revision, toolCall(revision)));
			await vi.advanceTimersByTimeAsync(1_000);
			expect(s.calls).toHaveLength(1);
			const closed = close(s);
			await vi.advanceTimersByTimeAsync(7_999);
			expect(closed.recorded).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(closed.recorded).toEqual([]);
		},
	);

	it.each(["a token", "an OAuth provider", "an address check"])(
		"waits for the host to finish %s after the request has ended",
		async (kind) => {
			const used: string[] = [];
			const late = async (name: string) => {
				await new Promise((resolve) => setTimeout(resolve, 1_000));
				used.push(name);
			};
			const s = setup(
				{},
				kind === "an address check"
					? { validateDestination: () => late("address checked") }
					: {},
			);
			const [source] = await s.runtime.connections();
			/** The SDK recognizes this shape and reads and saves the tokens itself. */
			class Provider {
				#saved = "saved";
				redirectUrl = "https://gateway/callback";
				clientMetadata = { redirect_uris: ["https://gateway/callback"] };
				clientInformation() {}
				saveTokens() {}
				redirectToAuthorization() {}
				saveCodeVerifier() {}
				codeVerifier() {
					return "";
				}
				async tokens() {
					await late(this.#saved);
					return { access_token: "refreshed", token_type: "Bearer" };
				}
			}
			const authProvider = Object.freeze(
				kind === "a token"
					? {
							token: async () => {
								await late("saved");
								return "refreshed";
							},
						}
					: new Provider(),
			);
			if (kind !== "an address check")
				s.runtime.connections = async () => [
					{ ...source, authProvider } as typeof source,
				];
			const seen = collect(s.send("2025-11-25", list("2025-11-25")));
			await settle();
			const closed = close(s);
			await settle();
			expect(closed.recorded).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1_000);
			await settle();
			expect(closed.recorded).toBeDefined();
			expect(used).toEqual([
				kind === "an address check" ? "address checked" : "saved",
			]);
			await vi.advanceTimersByTimeAsync(5_000);
			await settle();
			expect(used).toHaveLength(1);
			expect(seen.ended).toBe(true);
			expect(s.sent).toEqual([]);
		},
	);

	it.each([
		["a question from the server", { id: 900, method: "roots/list" }],
		[
			"progress in a session",
			{
				method: "notifications/progress",
				params: { progressToken: 0, progress: 1 },
			},
		],
	])("uses nothing of the host afterwards: %s", async (_name, message) => {
		let slow = false;
		let busy = 0;
		const used: string[] = [];
		/** A use of the host once the call runs: the first takes 5 seconds, each further one 1. */
		const host = async (name: string) => {
			if (!slow) return;
			busy++;
			const ms = used.push(name) === 1 ? 5_000 : 1_000;
			await new Promise((resolve) => setTimeout(resolve, ms));
			busy--;
		};
		const s = setup({}, { check: () => host("check") });
		const { connections } = s.runtime;
		s.runtime.connections = async () => {
			await host("connections");
			return connections();
		};
		const revision = "2025-11-25";
		const opened = await s.send(revision, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: revision,
				capabilities: { roots: {} },
				clientInfo: { name: "agent", version: "1" },
			},
		});
		await opened.text();
		collect(
			s.send(revision, toolCall(revision, { meta: { progressToken: 5 } }), {
				"mcp-session-id": opened.headers.get("mcp-session-id") ?? "",
			}),
		);
		await settle();
		slow = true;
		const call = s.calls[0] as Call;
		if ("params" in message)
			message.params.progressToken = Number(
				call.message.params?._meta?.progressToken,
			);
		call.answer(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								`data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`,
							),
						);
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
		);
		await settle();
		expect(busy).toBe(1);
		let after: { busy: number; used: number } | undefined;
		void s.gateway.close().then(() => {
			after = { busy, used: used.length };
		});
		await settle();
		expect(after).toBeUndefined();
		for (let second = 0; second < 7; second++) {
			await vi.advanceTimersByTimeAsync(1_000);
			await settle();
		}
		expect(after).toEqual({ busy: 0, used: used.length });
	});

	it("refuses requests afterwards", async () => {
		const s = setup();
		await s.gateway.close();
		const authenticate = vi.fn(async () => {});
		s.runtime.authenticate = authenticate;
		for (const revision of ["2025-11-25", modern])
			expect((await s.send(revision, toolCall(revision))).status).toBe(503);
		expect(authenticate).not.toHaveBeenCalled();
		expect(s.sent).toEqual([]);
	});
});
