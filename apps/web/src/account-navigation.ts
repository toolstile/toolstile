import {
	accountAuthHref,
	accountAuthSearch,
	safeLocalReturnTo,
} from "@toolstile/ui/account-navigation";
import { discardLegacyDialogSearch } from "./dashboard-local-dialogs";

// One app-owned default makes later navigation changes independent of auth components.
export const dashboardHref = "/app/connections";
const sensitiveParams =
	/^(?:password|code|token|access_token|refresh_token|id_token|client_secret|payload|capturedPayload)$/i;
const legacyDashboardPaths = new Set([
	"/access",
	"/activity",
	"/connections",
	"/devices",
	"/instance",
	"/settings",
	"/settings/endpoint",
	"/settings/instance",
	"/settings/security",
	"/settings/users",
]);
/** Redirect old page routes only; protocol routes never pass through this helper. */
export function legacyDashboardHref(path: string, search: string, hash = "") {
	const params = new URLSearchParams(discardLegacyDialogSearch(search));
	for (const key of [...params.keys()])
		if (sensitiveParams.test(key)) params.delete(key);
	const target =
		path === "/instance" ? "/app/settings/instance" : `/app${path}`;
	return safeLocalReturnTo(
		`${target}${params.size ? `?${params}` : ""}${hash ? `#${hash.replace(/^#/, "")}` : ""}`,
		dashboardHref,
	);
}
export function legacyRedirect(url: URL): string | undefined {
	const pathname =
		url.pathname.length > 1
			? url.pathname.replace(/\/+$/, "") || "/"
			: url.pathname;
	if (pathname === "/recover-account")
		return accountAuthHref(
			"recover-account",
			accountAuthSearch(Object.fromEntries(url.searchParams)),
		);
	if (legacyDashboardPaths.has(pathname))
		return legacyDashboardHref(pathname, url.search);
	return undefined;
}
