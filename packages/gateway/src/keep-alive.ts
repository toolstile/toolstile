export type KeepAliveOptions = {
	/**
	 * How long a response may stay silent, in milliseconds: every event stream carries a
	 * comment this often, and a request still running after it is answered as an event stream.
	 * 15 seconds by default; 0 turns both off.
	 */
	keepAliveMs?: number;
};
const comment = new TextEncoder().encode(": keepalive\n\n");
const eventStream = /^\s*text\/event-stream\s*(;|$)/i;
const refused = /;\s*q=0(\.0*)?\s*(;|$)/i;
const acceptsEvents = (request: Request) =>
	(request.headers.get("accept") ?? "")
		.split(",")
		.some((range) => eventStream.test(range) && !refused.test(range));

/** What follows the keep-alive comments: the events of `response`, or its JSON as events. */
async function eventsOf(response: Response) {
	if (
		response.body &&
		eventStream.test(response.headers.get("content-type") ?? "")
	)
		return response.body;
	const text = await response.text();
	// The answers to a batch travel as one event each.
	const messages = text.startsWith("[")
		? (JSON.parse(text) as unknown[]).map((message) => JSON.stringify(message))
		: text
			? [text]
			: [];
	return new Blob(
		messages.map((message) => `event: message\ndata: ${message}\n\n`),
	).stream();
}

function keptAlive(
	answer: Promise<Response>,
	intervalMs: number,
	signal: AbortSignal,
	disconnect: () => void,
) {
	const events = answer.then(async (response) =>
		(await eventsOf(response)).getReader(),
	);
	events.catch(() => {});
	let timer: ReturnType<typeof setInterval> | undefined;
	let open = true;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			// Some servers send the headers only with the first bytes of the body.
			controller.enqueue(comment);
			timer = setInterval(() => {
				// A reader that has not taken the last comment needs no further one.
				if ((controller.desiredSize ?? 0) > 0) controller.enqueue(comment);
			}, intervalMs);
			timer.unref?.();
			// Once the answer is there, its own events (and their keep-alives) take over.
			const quiet = () => clearInterval(timer);
			answer.then(quiet, quiet);
			signal.addEventListener(
				"abort",
				() => {
					quiet();
					if (open) controller.close();
					open = false;
					void events.then((reader) => reader.cancel()).catch(() => {});
				},
				{ once: true },
			);
		},
		async pull(controller) {
			try {
				const next = await (await events).read();
				if (!open) return;
				if (!next.done) return controller.enqueue(next.value);
				open = false;
				controller.close();
			} catch (error) {
				open = false;
				throw error;
			}
		},
		cancel() {
			open = false;
			disconnect();
		},
	});
	return new Response(body, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			"X-Accel-Buffering": "no",
		},
	});
}

/**
 * The response of `work`, unchanged when it is ready in time. `work` calls `running` once
 * nothing but the operation itself remains, after every check that may still choose an HTTP
 * status. If the response is not ready `intervalMs` later and the client accepts an event
 * stream, one opens with a comment, repeats it while the operation is silent and ends with
 * the response's messages. Comments reach only the client: they are not progress.
 *
 * `signal` aborts when the client disconnects, before or after the stream opened.
 */
export function withKeepAlive(
	request: Request,
	intervalMs = 15_000,
	work: (signal: AbortSignal, running: () => void) => Promise<Response>,
): Promise<Response> {
	const disconnected = new AbortController();
	const signal = AbortSignal.any([request.signal, disconnected.signal]);
	const enabled =
		Number.isFinite(intervalMs) && intervalMs >= 1 && acceptsEvents(request);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let settled = false;
	return new Promise((resolve, reject) => {
		const answer = work(signal, () => {
			if (!enabled || settled || timer) return;
			timer = setTimeout(() => {
				if (!signal.aborted)
					resolve(
						keptAlive(answer, intervalMs, signal, () => disconnected.abort()),
					);
			}, intervalMs);
			timer.unref?.();
		});
		const settle = () => {
			settled = true;
			clearTimeout(timer);
		};
		answer.then(settle, settle);
		answer.then(resolve, reject);
	});
}
