import {
	type Client,
	type RequestOptions,
	SdkError,
	SdkErrorCode,
} from "@modelcontextprotocol/client";

const minute = 60_000;
/** Every limit on what an upstream server may take or send, for each protocol revision. */
export const upstreamLimits = {
	/** Answering the handshake, a catalog page or a subscription request. */
	answerMs: minute,
	/** A tool call, prompt or resource read without a progress message. */
	callIdleMs: 10 * minute,
	/** A tool call, prompt or resource read in total, whatever progress it reports. */
	callTotalMs: 60 * minute,
	/** Taking the notice that a request was cancelled, which outlives the request itself. */
	cancelMs: 3_000,
	/** One response, one event-stream message or one paginated list, after decompression. */
	messageBytes: 16 * 1024 * 1024,
};

const size = (bytes: number) =>
	bytes >= 1024 * 1024
		? `${Math.floor(bytes / (1024 * 1024))} MiB`
		: `${bytes} bytes`;
/** An upstream server sent more than `upstreamLimits.messageBytes`; the rest is never read. */
export class UpstreamTooLargeError extends Error {
	constructor(readonly limit = upstreamLimits.messageBytes) {
		super(
			`The server's response is larger than ${size(limit)}, so Toolstile stopped reading it. Ask for less data at once.`,
		);
		this.name = "UpstreamTooLargeError";
	}
}

/** Measures a body: whether the bytes counted so far exceed `limit`. */
type Meter = (chunk: Uint8Array) => boolean;
function totalMeter(limit: number): Meter {
	let total = 0;
	return (chunk) => {
		total += chunk.byteLength;
		return total > limit;
	};
}
/** Counts each event on its own: a blank line (LF, CR or CRLF endings) starts the next one. */
function eventMeter(limit: number): Meter {
	let event = 0,
		emptyLine = true,
		afterCr = false;
	return (chunk) => {
		let at = 0,
			lf = chunk.indexOf(10),
			cr = chunk.indexOf(13);
		while (at < chunk.length) {
			if (lf !== -1 && lf < at) lf = chunk.indexOf(10, at);
			if (cr !== -1 && cr < at) cr = chunk.indexOf(13, at);
			const end = lf === -1 || cr === -1 ? Math.max(lf, cr) : Math.min(lf, cr);
			if (end === at && end === lf && afterCr) {
				// The second half of a CRLF ends no further line. After a blank line it belongs to
				// no event, and nothing is counted yet.
				if (event && ++event > limit) return true;
				afterCr = false;
				at++;
				continue;
			}
			if (end !== at) emptyLine = false;
			event += end === -1 ? chunk.length - at : end + 1 - at;
			// The blank line that ends an event belongs to none.
			if (end !== -1 && emptyLine) event = 0;
			if (event > limit) return true;
			afterCr = end !== -1 && end === cr;
			if (end === -1) break;
			emptyLine = true;
			at = end + 1;
		}
		return false;
	};
}
function metered(
	body: ReadableStream<Uint8Array>,
	exceeds: Meter,
	limit: number,
	onTooLarge?: (error: UpstreamTooLargeError) => void,
) {
	// An error here also cancels `body`, which closes the connection it is read from.
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				if (exceeds(chunk)) {
					const error = new UpstreamTooLargeError(limit);
					onTooLarge?.(error);
					throw error;
				}
				controller.enqueue(chunk);
			},
		}),
	);
}
const bodyReaders = [
	"arrayBuffer",
	"blob",
	"bytes",
	"formData",
	"json",
	"text",
] as const;
/**
 * `response` with a bounded body, counting the decompressed bytes as they arrive. An event
 * stream read through `body` may run forever, so there the limit applies to each message;
 * every other read, including `text()` and `json()` of an event stream, is bounded as a whole.
 */
export function boundResponse(
	response: Response,
	onTooLarge?: (error: UpstreamTooLargeError) => void,
): Response {
	if (!response.body) return response;
	const { status, statusText, headers, url } = response;
	const limit = upstreamLimits.messageBytes;
	const events = /^\s*text\/event-stream\s*(;|$)/i.test(
		headers.get("content-type") ?? "",
	);
	const body = metered(
		response.body,
		(events ? eventMeter : totalMeter)(limit),
		limit,
		onTooLarge,
	);
	/** Gives a response, and every copy of it, the original's address and size limit. */
	const complete = (bounded: Response): Response => {
		if (events)
			for (const reader of bodyReaders)
				Object.defineProperty(bounded, reader, {
					value: async () => {
						if (bounded.bodyUsed || !bounded.body)
							throw new TypeError("Body already used");
						return new Response(
							metered(bounded.body, totalMeter(limit), limit, onTooLarge),
							{ headers },
						)[reader]();
					},
				});
		return Object.defineProperties(bounded, {
			url: { value: url },
			clone: {
				value: () => complete(Response.prototype.clone.call(bounded)),
			},
		});
	};
	try {
		return complete(
			new Response(body, {
				status,
				// A server may send characters that a new response refuses.
				statusText: /^[\t\x20-\x7e\x80-\xff]*$/.test(statusText)
					? statusText
					: "",
				headers,
			}),
		);
	} catch (error) {
		// Such as a status code outside HTTP's range: nothing will read the body.
		void body.cancel().catch(() => {});
		throw error;
	}
}

/**
 * Settles with `work`, or rejects with the signal's reason as soon as it aborts. `work` has
 * already started, so its own later rejection is always observed (never left unhandled).
 */
export function untilAborted<T>(
	work: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (!signal) return work;
	work.catch(() => {});
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		work
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}
/**
 * Aborting `lost` gives the connection up: `client` closes, and its requests fail at once with
 * that reason, even if an answer arrives while it closes. The SDK reports a broken event
 * stream to no one, so a request would otherwise wait for its time limit. The pages of one
 * list count together.
 */
export function boundClient(client: Client, lost: AbortController) {
	const { signal } = lost;
	signal.addEventListener("abort", () => void client.close().catch(() => {}), {
		once: true,
	});
	/** The size of each list so far, by the cursor of its next page. */
	const listed = new Map<string, number>();
	const request = client.request.bind(client);
	client.request = (async (...args: Parameters<typeof request>) => {
		try {
			const result = await untilAborted(request(...args), signal);
			signal.throwIfAborted();
			const [{ method, params }] = args;
			const { cursor } = (params ?? {}) as { cursor?: string };
			const { nextCursor } = result as { nextCursor?: string };
			if (cursor !== undefined || nextCursor !== undefined) {
				const before =
					cursor === undefined ? undefined : listed.get(`${method} ${cursor}`);
				const size = (before ?? 0) + Buffer.byteLength(JSON.stringify(result));
				if (size > upstreamLimits.messageBytes) {
					const error = new UpstreamTooLargeError();
					lost.abort(error);
					throw error;
				}
				if (nextCursor !== undefined)
					listed.set(`${method} ${nextCursor}`, size);
			}
			return result;
		} catch (error) {
			throw signal.aborted ? signal.reason : error;
		}
	}) as typeof client.request;
}

/** Runs `work` with a signal that aborts after `limitMs`, as a request that timed out. */
export async function withDeadline<T>(
	limitMs: number,
	work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const deadline = new AbortController();
	const timer = setTimeout(
		() =>
			deadline.abort(
				new SdkError(
					SdkErrorCode.RequestTimeout,
					`The server did not finish within ${limitMs > minute ? `${limitMs / minute} minutes` : `${limitMs / 1000} seconds`}`,
				),
			),
		limitMs,
	);
	try {
		return await work(deadline.signal);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Runs one tool call, prompt or resource read with the same time limits whichever protocol
 * revision the agent speaks. A progress message restarts the idle limit, never the total.
 */
export function withinCallLimits<T>(
	options: RequestOptions,
	work: (options: RequestOptions) => Promise<T>,
): Promise<T> {
	return withDeadline(upstreamLimits.callTotalMs, (total) =>
		work({
			...options,
			signal: options.signal ? AbortSignal.any([options.signal, total]) : total,
			timeout: upstreamLimits.callIdleMs,
			resetTimeoutOnProgress: true,
		}),
	);
}
