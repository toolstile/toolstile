import { useQuery, useQueryClient } from "@tanstack/react-query";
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

/** Session presence alone does not establish permission to open the application. */
async function resolveAccountSession(
	checkAccess: AccountAccessCheck,
	signal?: AbortSignal,
): Promise<ResolvedSession> {
	signal?.throwIfAborted();
	const response = await fetch("/api/auth/get-session", {
		signal,
		credentials: "same-origin",
		cache: "no-store",
	});
	if (!response.ok) throw new Error("Unable to check your session.");
	const result: unknown = await response.json();
	if (result === null) return { status: "anonymous", userId: null };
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
	const allowed = await checkAccess(signal);
	signal?.throwIfAborted();
	return {
		status: allowed ? "authenticated" : "restricted",
		userId: result.user.id,
	};
}

/** Resolve a session without exposing application-specific access policy. */
export async function readAccountSession(
	checkAccess: AccountAccessCheck,
	signal?: AbortSignal,
) {
	return (await resolveAccountSession(checkAccess, signal)).status;
}

/** Each application supplies its own protected access check, stable across renders. */
export function useAccountSession(checkAccess: AccountAccessCheck) {
	const queryClient = useQueryClient();
	const checkRef = useRef(checkAccess);
	checkRef.current = checkAccess;
	const checkerId = checkerIdentity(checkAccess);
	const query = useQuery<ResolvedSession>({
		queryKey: ["accountSession", checkerId],
		// Only a signed-in answer is reused, briefly: every request is still authorized by the
		// server. Any other answer is checked again on mount, so signing in on this page and
		// moving on within the app never reads a cached "anonymous".
		staleTime: (query) =>
			query.state.data?.status === "authenticated" ? 30_000 : 0,
		refetchOnWindowFocus: true,
		queryFn: ({ signal }) => resolveAccountSession(checkRef.current, signal),
	});
	const retry = useCallback(() => {
		void queryClient.resetQueries({
			queryKey: ["accountSession", checkerId],
		});
	}, [queryClient, checkerId]);
	const status: AccountSessionStatus = query.isPending
		? "loading"
		: query.isError
			? "error"
			: query.data.status;
	return {
		status,
		userId:
			status === "authenticated" || status === "restricted"
				? (query.data?.userId ?? null)
				: null,
		retry,
	};
}
