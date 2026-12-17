import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";

/** Subscribes to a CSS media query; returns false during SSR or without matchMedia. */
export function useMediaQuery(query: string): boolean {
	return useSyncExternalStore(
		(onChange) => {
			if (typeof matchMedia !== "function") return () => {};
			const list = matchMedia(query);
			list.addEventListener("change", onChange);
			return () => list.removeEventListener("change", onChange);
		},
		() => typeof matchMedia === "function" && matchMedia(query).matches,
		() => false,
	);
}

/** Polls on an interval while the document is visible and re-fires on tab return. */
export function useVisibilityPoll(
	tick: () => void | Promise<unknown>,
	intervalMs: number,
	enabled = true,
	{
		onFocus = false,
		onReturn,
	}: { onFocus?: boolean; onReturn?: () => void | Promise<unknown> } = {},
) {
	const saved = useRef({ tick, onReturn });
	saved.current = { tick, onReturn };
	useEffect(() => {
		if (!enabled) return;
		let inFlight = false;
		let timer: number | undefined;
		const run = (returning: boolean) => {
			if (inFlight || document.visibilityState === "hidden") return;
			const fn = returning
				? (saved.current.onReturn ?? saved.current.tick)
				: saved.current.tick;
			const result = fn();
			if (result && typeof result.then === "function") {
				inFlight = true;
				void result
					.catch(() => undefined)
					.finally(() => {
						inFlight = false;
					});
			}
		};
		const schedule = () => {
			window.clearInterval(timer);
			timer =
				document.visibilityState === "hidden"
					? undefined
					: window.setInterval(() => run(false), intervalMs);
		};
		const returned = () => run(true);
		const onVisibility = () => {
			schedule();
			returned();
		};
		schedule();
		document.addEventListener("visibilitychange", onVisibility);
		if (onFocus) window.addEventListener("focus", returned);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisibility);
			if (onFocus) window.removeEventListener("focus", returned);
		};
	}, [enabled, intervalMs, onFocus]);
}

/** Serializes an async UI action so concurrent clicks cannot double-fire. */
export function useSingleFlight() {
	const [busy, setBusy] = useState(false);
	const inFlight = useRef(false);
	const run = useCallback(
		async <T>(work: () => Promise<T>): Promise<T | undefined> => {
			if (inFlight.current) return undefined;
			inFlight.current = true;
			setBusy(true);
			try {
				return await work();
			} finally {
				inFlight.current = false;
				setBusy(false);
			}
		},
		[],
	);
	return { busy, run };
}
