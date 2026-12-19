import { useQueries } from "@tanstack/react-query";
import { useRef } from "react";

/** Loaders for the sidebar's actionable counts, keyed by navigation section id. */
export type NavigationCountLoaders = Record<string, () => Promise<number>>;

/** Cache key for one sidebar count in `scopeKey` (typically the workspace or user id). */
export const navigationCountQueryKey = (scopeKey: string, id: string) =>
	["navigationCount", scopeKey, id] as const;

/**
 * Counts of waiting work for sidebar sections (pending approvals, tool changes to review),
 * fetched and cached via TanStack Query per `scopeKey`. A refused or failed load shows no
 * count rather than an error: the sidebar never blocks on these.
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
