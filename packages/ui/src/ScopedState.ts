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

type Loaded<T> = { key: string; data?: T; error?: string };

/**
 * Loads `key`'s data via TanStack Query within `scope`, deduplicating in-flight requests and
 * caching results across mounts. `current` is the settled result for this key (null while
 * loading); `latest` keeps the previous result in this scope while a newer key loads. `set`
 * updates the cached value for the current key.
 */
export function useLoaded<T>({
	scope = "",
	key,
	load,
	failure,
	staleTime,
}: {
	scope?: string;
	key: string;
	/** Nothing loads while this is undefined. */
	load: (() => Promise<T>) | undefined;
	/** The error shown on failure, or how to describe the thrown error. */
	failure: string | ((error: unknown) => string);
	staleTime?: number;
}) {
	const queryClient = useQueryClient();
	const work = useRef(load);
	work.current = load;
	const describe = useRef(failure);
	describe.current = failure;
	const enabled = Boolean(load);
	const queryKey = ["loaded", scope, key] as const;
	const query = useQuery<T>({
		queryKey,
		enabled,
		...(staleTime !== undefined ? { staleTime } : {}),
		placeholderData: (previousData, previousQuery) =>
			previousQuery?.queryKey[1] === scope ? previousData : undefined,
		queryFn: async () => {
			const run = work.current;
			if (!run) throw new Error("Loader unavailable");
			return await run();
		},
	});
	const set = useCallback(
		(data: T) => {
			queryClient.setQueryData<T>(["loaded", scope, key], data);
		},
		[queryClient, scope, key],
	);
	let current: Loaded<T> | null = null;
	let latest: Loaded<T> | null = null;
	if (enabled) {
		if (query.isError) {
			const message = describe.current;
			current = {
				key,
				error: typeof message === "string" ? message : message(query.error),
			};
			latest = current;
		} else if (!query.isPending) {
			if (query.isPlaceholderData) {
				latest = { key, data: query.data };
			} else {
				current = { key, data: query.data };
				latest = current;
			}
		}
	}
	return { current, latest, set };
}
