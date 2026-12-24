import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef } from "react";

export type AccountSessionStatus =
	| "loading"
	| "authenticated"
	| "anonymous"
	| "restricted"
	| "error";
type AccountAccessCheck = (signal?: AbortSignal) => Promise<boolean>;

type ResolvedSession = {
	status: "authenticated" | "anonymous" | "restricted";
	userId: string | null;
};
/** `error` is someone new whose access is not known yet; it replaces the last user's answer. */
type CachedSession =
	| ResolvedSession
	| { status: "error"; userId: string | null };

const checkerIds = new WeakMap<AccountAccessCheck, number>();
let nextCheckerId = 1;
function checkerIdentity(fn: AccountAccessCheck) {
	let id = checkerIds.get(fn);
	if (!id) {
		id = nextCheckerId++;
		checkerIds.set(fn, id);
	}
	return id;
}

/** The signed-in user's id, or null when nobody is signed in. */
async function readSessionUser(signal?: AbortSignal): Promise<string | null> {
	signal?.throwIfAborted();
	const response = await fetch("/api/auth/get-session", {
		signal,
		credentials: "same-origin",
		cache: "no-store",
	});
	// A refusal is an answer, not an outage: nobody is signed in.
	if (response.status === 401) return null;
	if (!response.ok) throw new Error("Unable to check your session.");
	const result: unknown = await response.json();
	if (result === null) return null;
	if (
		typeof result !== "object" ||
		!("session" in result) ||
		!result.session ||
		typeof result.session !== "object" ||
		!("user" in result) ||
		!result.user ||
		typeof result.user !== "object" ||
		!("id" in result.user) ||
		typeof result.user.id !== "string"
	)
		throw new Error("Unable to check your session.");
	signal?.throwIfAborted();
	return result.user.id;
}

/** Session presence alone does not establish permission to open the application. */
async function resolveAccess(
	userId: string | null,
	checkAccess: AccountAccessCheck,
	signal?: AbortSignal,
): Promise<ResolvedSession> {
	if (userId === null) return { status: "anonymous", userId };
	const allowed = await checkAccess(signal);
	signal?.throwIfAborted();
	return { status: allowed ? "authenticated" : "restricted", userId };
}

/** Everything loaded so far was loaded for the last session; the next one starts empty. */
function forgetLoadedData(queryClient: QueryClient) {
	queryClient.removeQueries({
		predicate: (query) => query.queryKey[0] !== "accountSession",
	});
}

/** Resolve a session without exposing application-specific access policy. */
export async function readAccountSession(
	checkAccess: AccountAccessCheck,
	signal?: AbortSignal,
) {
	const userId = await readSessionUser(signal);
	return (await resolveAccess(userId, checkAccess, signal)).status;
}

/** How soon a failed check runs again while the last answer stays on screen. */
const recheckMs = 15_000;
/** How often an open page checks that its user is still the one signed in. */
const confirmMs = 60_000;

/**
 * Each application supplies its own protected access check, stable across renders. A check that
 * fails, such as during a restart or a network drop, keeps the last answer and runs again
 * shortly; `error` means there is no answer to keep. Signing out, a revoked session or another
 * user signing in always replaces the answer.
 */
export function useAccountSession(checkAccess: AccountAccessCheck) {
	const queryClient = useQueryClient();
	const checkRef = useRef(checkAccess);
	checkRef.current = checkAccess;
	const checkerId = checkerIdentity(checkAccess);
	const query = useQuery<CachedSession>({
		queryKey: ["accountSession", checkerId],
		// Only a signed-in answer is reused, briefly: every request is still authorized by the
		// server. Any other answer is checked again on mount, so signing in on this page and
		// moving on within the app never reads a cached "anonymous".
		staleTime: (query) =>
			query.state.data?.status === "authenticated" ? 30_000 : 0,
		// The session may have ended in another tab, however recently it was checked here.
		refetchOnWindowFocus: "always",
		// Pages poll, so a session that ends or changes in another window must not go unnoticed.
		refetchInterval: ({ state }) => {
			if (!state.data) return false;
			if (state.status === "error" || state.data.status === "error")
				return recheckMs;
			return state.data.status === "authenticated" ? confirmMs : false;
		},
		queryFn: async ({ signal }) => {
			const before = queryClient.getQueryData<CachedSession>([
				"accountSession",
				checkerId,
			])?.userId;
			const userId = await readSessionUser(signal);
			const changed = Boolean(before) && before !== userId;
			try {
				return await resolveAccess(userId, checkRef.current, signal);
			} catch (error) {
				if (!changed || signal.aborted) throw error;
				return { status: "error", userId };
			} finally {
				// Last, so nothing the old page loaded during the check stays behind.
				if (changed) forgetLoadedData(queryClient);
			}
		},
	});
	/** Checks again from the start, keeping nothing from the last session. */
	const retry = useCallback(() => {
		forgetLoadedData(queryClient);
		void queryClient.resetQueries({
			queryKey: ["accountSession", checkerId],
		});
	}, [queryClient, checkerId]);
	const status: AccountSessionStatus =
		query.data?.status ?? (query.isError ? "error" : "loading");
	return {
		status,
		userId:
			status === "authenticated" || status === "restricted"
				? (query.data?.userId ?? null)
				: null,
		retry,
	};
}
