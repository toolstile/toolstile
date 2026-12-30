import { AsyncLocalStorage } from "node:async_hooks";

/** How long closing a gateway waits for what it was still running, in milliseconds. It covers
 * a cancellation notice and the end of a session, one after the other. */
export const closeLimitMs = 8_000;

type Track = <T>(work: Promise<T>) => Promise<T>;
const tracking = new AsyncLocalStorage<Track>();
/** Adds work to the gateway that handles the current request, so that closing it waits for
 * the work. Outside a gateway it does nothing. */
export const tracker = (): Track => tracking.getStore() ?? ((work) => work);

/** `host`, with whatever its methods return tracked. They still run on `host` itself. */
export const trackedCalls = <T extends object>(host: T, track: Track): T =>
	// The stand-in is another object, so a frozen host can be wrapped too.
	new Proxy(Object.create(host) as T, {
		get(_, key) {
			const value: unknown = Reflect.get(host, key);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const result = value.apply(host, args);
				if (typeof result?.then === "function") track(Promise.resolve(result));
				return result;
			};
		},
	});

/** What one gateway is running, including work that outlives the request it began with. */
export function runningWork() {
	const running = new Set<Promise<unknown>>();
	const track: Track = (work) => {
		const done = () => running.delete(work);
		running.add(work);
		work.then(done, done);
		return work;
	};
	return {
		track,
		run: <T>(work: () => Promise<T>) =>
			tracking.run(track, () => track(work())),
		/** Waits until nothing runs, at most `limitMs`. */
		async ended(limitMs: number) {
			const idle = async () => {
				do {
					await Promise.allSettled(running);
					// What just ended may start more work before the next turn of the event loop.
					await new Promise((resolve) => setImmediate(resolve));
				} while (running.size);
			};
			await settlesWithin(idle(), limitMs);
		},
	};
}

/** True only when `work` fulfills within `limitMs`. A rejection or a still-pending
 * promise both report false, so the caller can fall back to a hard reset. */
export async function settlesWithin(
	work: Promise<unknown>,
	limitMs: number,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => false,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), limitMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
