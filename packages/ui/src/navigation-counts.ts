import {
	type QueryClient,
	useQueries,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";

/** Loaders for the sidebar's actionable counts, keyed by navigation section id. */
export type NavigationCountLoaders = Record<string, () => Promise<number>>;

/** Cache key for one sidebar count in `scopeKey` (typically the workspace or user id). */
export const navigationCountQueryKey = (scopeKey: string, id: string) =>
	["navigationCount", scopeKey, id] as const;

/** How often waiting work is counted again while the tab is visible. */
export const NAVIGATION_COUNT_POLL_MS = 30_000;

/** Counts one section again now, after a change to its waiting work. */
export function refreshNavigationCount(queryClient: QueryClient, id: string) {
	void queryClient.invalidateQueries({
		predicate: ({ queryKey }) =>
			queryKey[0] === "navigationCount" && queryKey[2] === id,
	});
}

/** Counts a section again when its own page sees the number change, so the two agree. */
export function useNavigationCountSync(id: string, count: number | undefined) {
	const queryClient = useQueryClient();
	const seen = useRef(count);
	useEffect(() => {
		if (count === undefined || count === seen.current) return;
		if (seen.current !== undefined) refreshNavigationCount(queryClient, id);
		seen.current = count;
	}, [queryClient, id, count]);
}

/**
 * Counts of waiting work for sidebar sections (pending approvals, tool changes to review),
 * fetched and cached via TanStack Query per `scopeKey`. They load again on an interval while
 * the tab is visible and when it is shown again. A failed load keeps the last count, or shows
 * none, rather than an error: the sidebar never blocks on these.
 */
export function useNavigationCounts(
	loaders: NavigationCountLoaders,
	scopeKey: string,
) {
	const entries = Object.entries(loaders);
	const loadersRef = useRef(loaders);
	loadersRef.current = loaders;
	const results = useQueries({
		queries: entries.map(([id]) => ({
			queryKey: navigationCountQueryKey(scopeKey, id),
			enabled: Boolean(scopeKey),
			refetchInterval: NAVIGATION_COUNT_POLL_MS,
			refetchOnWindowFocus: "always" as const,
			queryFn: async () => {
				const load = loadersRef.current[id];
				if (!load) return 0;
				return await load();
			},
		})),
	});
	const counts: Record<string, number> = {};
	for (let index = 0; index < entries.length; index++) {
		const [id] = entries[index];
		const value = results[index]?.data;
		if (typeof value === "number") counts[id] = value;
	}
	return counts;
}

/** Adds each section's count to its navigation item; zero and unknown counts show nothing. */
export function withNavigationCounts<T extends { id: string }>(
	items: T[],
	counts: Record<string, number>,
): (T & { count?: number })[] {
	return items.map((item) =>
		counts[item.id] ? { ...item, count: counts[item.id] } : item,
	);
}
