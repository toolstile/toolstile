import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";

/** Local drafts and secrets belong to one view. Old asynchronous setters cannot cross views. */
export function useScopedState<T>(scope: string, initial: T) {
	const current = useRef({ key: scope });
	if (current.current.key !== scope) current.current = { key: scope };
	const generation = current.current;
	const fallback = useRef(initial);
	fallback.current = initial;
	const [state, setState] = useState({ generation, value: initial });
	const value = state.generation === generation ? state.value : initial;
	const set = useCallback(
		(next: T | ((previous: T) => T)) => {
			if (current.current !== generation) return;
			setState((previous) => {
				if (current.current !== generation) return previous;
				const value =
					previous.generation === generation
						? previous.value
						: fallback.current;
				return {
					generation,
					value:
						typeof next === "function"
							? (next as (value: T) => T)(value)
							: next,
				};
			});
		},
		[generation],
	);
	return [value, set] as const;
}

/**
 * Who a loaded result belongs to: the panel that loads it, then the signed-in user (or the view
 * key that includes them), then anything else that sets it apart. Panels with different names
 * never share a result, and neither do two users.
 */
export type LoadedScope = readonly [
	panel: string,
	owner: string,
	...rest: string[],
];
type Loaded<T> = { key: string; data?: T; error?: string };

/**
 * Loads `key`'s data via TanStack Query within `scope`, deduplicating in-flight requests and
 * caching results across mounts. `current` is the result for this key (null while it first
 * loads); `latest` also keeps the previous result in this scope while another key loads. A
 * background load that fails keeps the last good result; only a load with nothing to show, or
 * one asked for with `refresh`, reports its error.
 *
 * Call `refresh` after a change. It drops every cached result in the scope, so no later visit
 * shows one from before the change, and loads the ones on screen again. Until that settles this
 * view keeps its last result and `refreshing` is true. Resolves to whether this key loaded.
 *
 * `set` updates the cached value for the current key. `poll` reloads every that many
 * milliseconds while the tab is visible, and whenever the tab is shown again.
 */
export function useLoaded<T>({
	scope,
	key,
	load,
	failure,
	staleTime,
	poll,
}: {
	scope: LoadedScope;
	key: string;
	/** Nothing loads while this is undefined. */
	load: (() => Promise<T>) | undefined;
	/** The error shown on failure, or how to describe the thrown error. */
	failure: string | ((error: unknown) => string);
	staleTime?: number;
	poll?: number;
}) {
	const queryClient = useQueryClient();
	const work = useRef(load);
	work.current = load;
	const enabled = Boolean(load);
	// One string, so a scope never matches a longer one that starts the same way.
	const scopeId = JSON.stringify(scope);
	const freshFor = staleTime ?? poll;
	const query = useQuery<T>({
		queryKey: ["loaded", scopeId, key],
		enabled,
		...(freshFor !== undefined ? { staleTime: freshFor } : {}),
		refetchInterval: poll ?? false,
		refetchOnWindowFocus: poll ? "always" : false,
		queryFn: async () => {
			const run = work.current;
			if (!run) throw new Error("Loader unavailable");
			return await run();
		},
	});
	// What this view last showed. It lives here and not in the cache, so it cannot reach the
	// next visit once `refresh` has dropped it.
	const [shown, setShown] = useState<{
		scopeId: string;
		key: string;
		data: T;
	}>();
	const last = shown?.scopeId === scopeId ? shown : undefined;
	// A failed load's error, kept while a poll tries again so the message and its retry stay put.
	const [failed, setFailed] = useState<{
		scopeId: string;
		key: string;
		error: unknown;
	}>();
	const lastFailure =
		failed?.scopeId === scopeId && failed.key === key ? failed : undefined;
	const refresh = useCallback(async () => {
		setFailed(undefined);
		await queryClient.resetQueries({ queryKey: ["loaded", scopeId] });
		return (
			queryClient.getQueryState(["loaded", scopeId, key])?.status === "success"
		);
	}, [queryClient, scopeId, key]);
	const set = useCallback(
		(data: T) => {
			queryClient.setQueryData<T>(["loaded", scopeId, key], data);
		},
		[queryClient, scopeId, key],
	);
	let current: Loaded<T> | null = null;
	let latest: Loaded<T> | null = null;
	let refreshing = false;
	if (enabled) {
		const { data } = query;
		if (data !== undefined) {
			current = { key, data };
			latest = current;
			if (last?.key !== key || last.data !== data)
				setShown({ scopeId, key, data });
			if (failed) setFailed(undefined);
		} else if (query.isError || lastFailure) {
			const error = query.isError ? query.error : lastFailure?.error;
			if (!lastFailure || lastFailure.error !== error)
				setFailed({ scopeId, key, error });
			current = {
				key,
				error: typeof failure === "string" ? failure : failure(error),
			};
			latest = last?.key === key ? { ...current, data: last.data } : current;
		} else if (last) {
			latest = { key, data: last.data };
			if (last.key === key) {
				current = latest;
				refreshing = true;
			}
		}
	}
	return { current, latest, refreshing, refresh, set };
}
