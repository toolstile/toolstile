import { ListChecksIcon, UserCheckIcon } from "@phosphor-icons/react";
import {
	Link,
	Navigate,
	useBlocker,
	useLocation,
	useNavigate,
	useSearch,
} from "@tanstack/react-router";
import type {
	AccessSearch,
	DashboardDialog,
	Snapshot,
} from "@toolstile/api/contract";
import {
	connectionAccess,
	connectionAccessLabel,
	UserMenu,
} from "@toolstile/ui";
import { AccountSessionBoundary } from "@toolstile/ui/account-gate";
import {
	accountAuthContext,
	accountAuthHref,
} from "@toolstile/ui/account-navigation";
import { accessDraftKey } from "@toolstile/ui/access-rules";
import { AuthLoading } from "@toolstile/ui/auth-loading";
import { useSetupProgress } from "@toolstile/ui/setup";
import type { SetupState } from "@toolstile/ui/setup-contract";
import {
	type DashboardDialogSelection,
	DashboardShell,
	type DashboardShellLink,
	settingsNavigation,
	settingsPageFor,
	useDashboardClients,
	useNavigationCounts,
	useQuery,
	useQueryClient,
	useScopedState,
	withNavigationCounts,
} from "@toolstile/ui/shell";
import { useToastFeedback } from "@toolstile/ui/toast";
import {
	type ComponentType,
	lazy,
	type ReactNode,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { AccountRedirect } from "./AccountRedirect";
import { useAccountSession } from "./account-session";
import { createInstanceClient, DashboardAppContext } from "./dashboard-context";

type CatalogDialogProps = { onClose(): void; onUnavailable(): void };

// A chunk that fails to load closes the catalog and reports it instead of
// unmounting the dashboard.
function CatalogUnavailable({ onUnavailable }: CatalogDialogProps) {
	useEffect(onUnavailable, [onUnavailable]);
	return null;
}

// Loaded when the catalog first opens; most visits never open it.
const CatalogDialog = lazy(
	(): Promise<{ default: ComponentType<CatalogDialogProps> }> =>
		import("./CatalogDialog").then(
			(module) => ({ default: module.CatalogDialog }),
			() => ({ default: CatalogUnavailable }),
		),
);

const destinations = {
	connections: "/app/connections",
	devices: "/app/devices",
	access: "/app/access",
	approvals: "/app/approvals",
	"tool-reviews": "/app/tool-reviews",
	activity: "/app/activity",
	settings: "/app/settings/endpoint",
} as const;
const settingsPages = {
	security: {
		label: "Security",
		description: "Recovery codes, sign-in methods and account deletion",
	},
	endpoint: {
		label: "Endpoint",
		description: "Point your agents' MCP clients at this address",
	},
	instance: {
		label: "Instance",
		description: "Registration, network access, retention and telemetry",
	},
	users: {
		label: "Users",
		description: "Invitations and the people on this instance",
	},
} as const;
type SettingsPage = keyof typeof settingsPages;
const operatorSettingsPages: SettingsPage[] = ["instance", "users"];
const settingsGroups = (operator: boolean) =>
	settingsNavigation(settingsPages, [
		["Account", ["security"]],
		["Gateway", ["endpoint"]],
		// Instance administration is only offered to operators; the server enforces it too.
		...(operator ? [["Instance", operatorSettingsPages] as const] : []),
	]);
type LocalDialogs = {
	modal?: DashboardDialog;
	selection?: DashboardDialogSelection;
	accountAction?: "recovery" | "delete";
	/** The connector catalog; any other dialog replaces it. */
	catalog?: boolean;
};
const extraNavigation = [
	{
		id: "approvals",
		label: "Approvals",
		icon: UserCheckIcon,
		description:
			"Tool calls waiting for your approval, checked before they run",
	},
	{
		id: "tool-reviews",
		label: "Tool reviews",
		icon: ListChecksIcon,
		description:
			"New and changed tools stay hidden from agents until someone accepts them",
	},
];
const navigationGroups = [
	{
		id: "gateway",
		label: "Gateway",
		items: [
			"connections",
			"devices",
			"access",
			"approvals",
			"tool-reviews",
			"activity",
		],
	},
];
// Every navigation states the access view so leaving the access page clears it; the
// approvals and activity views are cleared too and only set by their pages.
const accessSearch = (search?: AccessSearch) => ({
	server: search?.server,
	capability: search?.capability,
	toolStatus: search?.toolStatus,
	query: search?.query,
	agent: search?.agent,
	status: undefined,
	page: undefined,
	approvalId: undefined,
	connection: undefined,
	tab: undefined,
	outcome: undefined,
	origin: undefined,
	request: undefined,
	debugPayloadId: undefined,
});

/** The dashboard layout: session and data loading, then the shell around the page in `children`. */
export function DashboardApp({
	section,
	settingsPage,
	children,
}: {
	section: string;
	settingsPage?: string;
	/** The page route's outlet, rendered once the snapshot has loaded. */
	children: ReactNode;
}) {
	const navigate = useNavigate();
	const search = useSearch({ from: "/app" });
	const href = useLocation({ select: (location) => location.href });
	const pathname = useLocation({ select: (location) => location.pathname });
	const session = useAccountSession();
	const [accessDirty, setAccessDirty] = useState(false);
	const accessConnections = useRef<Snapshot["connections"]>([]);
	const accessBlocker = useBlocker({
		shouldBlockFn: ({ current, next }) =>
			accessDirty &&
			(current.pathname !== next.pathname ||
				accessDraftKey(current.search, accessConnections.current) !==
					accessDraftKey(next.search, accessConnections.current)),
		enableBeforeUnload: accessDirty,
		withResolver: true,
	});
	const page = settingsPageFor(section, settingsPage, settingsPages);
	const [setup, setSetup] = useScopedState<SetupState | null>(
		session.userId ?? "anonymous",
		null,
	);
	const setupProgress = useSetupProgress(setSetup);
	const notify = useToastFeedback(session.userId ?? "anonymous");
	const activeIdentity = useRef(session.userId);
	activeIdentity.current = session.userId;
	const {
		api,
		extra: instanceApi,
		connectors,
		endpoint,
	} = useDashboardClients({
		fallbackOrigin: "http://127.0.0.1:4310",
		extra: createInstanceClient,
	});
	const queryClient = useQueryClient();
	const loadStarters = useCallback(
		(connection: { connectorId?: string | null; url: string }) =>
			connectors.connectorStarters(connection),
		[connectors],
	);
	const bootstrapKey = ["ossDashboardBootstrap", session.userId ?? ""] as const;
	const bootstrapQuery = useQuery({
		queryKey: bootstrapKey,
		enabled: session.status === "authenticated" && Boolean(session.userId),
		staleTime: 30_000,
		queryFn: async ({ signal }) => {
			const identity = session.userId;
			if (!identity) throw new Error("Unauthenticated");
			const applySetup = setupProgress.reloadStarted();
			const [snapshot, progress] = await Promise.all([
				api.snapshot(),
				instanceApi.setupStatus(undefined, { signal }),
			]);
			applySetup(progress);
			return { identity, data: snapshot };
		},
	});
	const loaded =
		bootstrapQuery.data && bootstrapQuery.data.identity === session.userId
			? bootstrapQuery.data
			: null;
	const data = loaded?.data ?? null;
	const loading = bootstrapQuery.isPending;
	const loadError =
		!data && bootstrapQuery.isError
			? "Unable to load your account. Try again to continue."
			: "";
	accessConnections.current = data?.connections ?? [];
	// Dialogs close on every navigation and when the signed-in user changes.
	const [dialogs, setDialogs] = useScopedState<LocalDialogs>(
		JSON.stringify([href, data?.user.email]),
		{},
	);
	const closeDialogs = () => setDialogs({});
	// A dialog the catalog opened in its place stays open.
	const closeCatalog = useCallback(
		() => setDialogs((current) => (current.catalog ? {} : current)),
		[setDialogs],
	);
	const catalogUnavailable = useCallback(() => {
		closeCatalog();
		notify(
			"The catalog could not load. Reload the page to try again.",
			"error",
		);
	}, [closeCatalog, notify]);
	const reload = useCallback(async () => {
		const identity = session.userId;
		if (!identity || activeIdentity.current !== identity) return;
		try {
			await queryClient.fetchQuery({
				queryKey: ["ossDashboardBootstrap", identity],
				staleTime: 0,
				queryFn: async ({ signal }) => {
					const applySetup = setupProgress.reloadStarted();
					const [snapshot, progress] = await Promise.all([
						api.snapshot(),
						instanceApi.setupStatus(undefined, { signal }),
					]);
					applySetup(progress);
					return { identity, data: snapshot };
				},
			});
		} catch (error) {
			if (data)
				notify(
					"Unable to refresh the dashboard. Showing the last loaded data; reload the page to try again.",
					"error",
				);
			throw error;
		}
	}, [
		session.userId,
		queryClient,
		setupProgress,
		api,
		instanceApi,
		data,
		notify,
	]);
	function retryLoad() {
		if (!session.userId || activeIdentity.current !== session.userId) return;
		void queryClient.resetQueries({ queryKey: bootstrapKey });
	}
	// Waiting approvals and tool changes, shown on their sidebar items.
	const navigationCounts = useNavigationCounts(
		session.status === "authenticated"
			? {
					approvals: () =>
						instanceApi
							.listApprovals({ status: "pending" })
							.then((list) => list.total),
					"tool-reviews": () =>
						instanceApi
							.toolReviewSummary()
							.then((summary) =>
								summary.connections.reduce(
									(total, connection) => total + connection.pending,
									0,
								),
							),
				}
			: {},
		session.userId ?? "",
	);
	const navigation = withNavigationCounts(extraNavigation, navigationCounts);
	const userId = session.userId ?? "";
	// A stable value: pages re-render for their data, not for every dashboard render.
	const appContext = useMemo(
		() =>
			data && {
				data,
				userId,
				isCurrentUser: (identity: string) =>
					activeIdentity.current === identity,
				reload,
				instanceApi,
				connectors,
				endpoint,
				openDialog: (
					modal: DashboardDialog,
					selection?: DashboardDialogSelection,
				) => setDialogs({ modal, selection }),
				accountAction: dialogs.accountAction,
				onAccountAction: (accountAction: LocalDialogs["accountAction"]) =>
					setDialogs({ accountAction }),
			},
		[
			data,
			userId,
			reload,
			instanceApi,
			connectors,
			endpoint,
			setDialogs,
			dialogs.accountAction,
		],
	);
	// Keep the dashboard mounted for navigation after the initial authenticated snapshot.
	const sidebar = {
		section,
		destinations,
		renderLink: ({ to, search, children, ...props }: DashboardShellLink) => (
			<Link
				to={to}
				// Each page starts from its own view; another page's filters never follow.
				search={{
					...accessSearch(search),
					oauth: undefined,
					oauthConnection: undefined,
				}}
				{...props}
			>
				{children}
			</Link>
		),
	};
	if (session.status !== "authenticated")
		return (
			<AccountSessionBoundary session={session} authenticated={null}>
				<AccountRedirect
					href={accountAuthHref("sign-in", accountAuthContext(href))}
				/>
			</AccountSessionBoundary>
		);
	if (!data && (loading || !loadError)) return <AuthLoading />;
	if (!data || !appContext)
		return (
			<AuthLoading
				error={
					loadError || "Unable to load your account. Try again to continue."
				}
				onRetry={retryLoad}
			/>
		);
	const operatorOnly =
		page !== undefined &&
		operatorSettingsPages.includes(page) &&
		!data.user.operator;
	return (
		<DashboardAppContext.Provider value={appContext}>
			<DashboardShell
				onBrowseConnectors={() => setDialogs({ catalog: true })}
				accessNavigation={{
					onDirtyChange: setAccessDirty,
					blocked:
						accessBlocker.status === "blocked" ? accessBlocker : undefined,
				}}
				scopeKey={pathname}
				{...sidebar}
				data={data}
				connectionAccessSummary={(connectionId, short) =>
					connectionAccessLabel(connectionAccess(data, connectionId), short)
				}
				api={api}
				connectionRequests={connectors}
				// Only for operators of a server started with TOOLSTILE_STDIO=on in local mode.
				localCommands={
					data.localCommands
						? { add: (input) => instanceApi.addLocalCommand(input) }
						: undefined
				}
				reload={reload}
				oauthStatus={search.oauth}
				oauthConnectionId={search.oauthConnection}
				onOAuthStatusConsumed={() =>
					void navigate({
						to: pathname,
						search: (previous) => ({
							...previous,
							oauth: undefined,
							oauthConnection: undefined,
						}),
						replace: true,
						resetScroll: false,
					})
				}
				endpoint={endpoint}
				navigate={(to, access, options) =>
					navigate({
						to,
						replace: options?.replace,
						hash: options?.hash,
						resetScroll: to.endsWith("/access") ? false : !options?.replace,
						search: {
							...accessSearch(access),
							oauth: undefined,
							oauthConnection: undefined,
						},
					})
				}
				accessView={{
					server: search.server,
					capability: search.capability,
					toolStatus: search.toolStatus,
					query: search.query,
					agent: search.agent,
				}}
				extraNavigation={navigation}
				navigationGroups={navigationGroups}
				everyoneAccess={instanceApi}
				loadStarters={loadStarters}
				dialog={{
					modal: dialogs.modal,
					selection: dialogs.selection,
					onChange: (modal, selection) =>
						setDialogs(modal ? { modal, selection } : {}),
					onClose: closeDialogs,
				}}
				setup={
					setup && {
						state: setup,
						api: instanceApi,
						endpoint,
						onState: setupProgress.onState,
						onViewCall: (request: string) =>
							navigate({
								to: "/app/activity",
								search: { ...accessSearch(), request },
							}),
					}
				}
				activityView={{
					tab: search.tab,
					outcome: search.outcome,
					query: search.query,
					page: search.page,
					source: search.origin,
					request: search.request,
				}}
				onActivityViewChange={({ source, ...view }, replace) =>
					navigate({
						to: "/app/activity",
						replace,
						resetScroll: false,
						search: {
							...accessSearch(),
							...view,
							origin: source,
							debugPayloadId:
								view.tab === "debug" ? search.debugPayloadId : undefined,
						},
					})
				}
				debug={{
					selectedPayloadId: search.debugPayloadId,
					onSelectPayload: (debugPayloadId) =>
						navigate({
							to: "/app/activity",
							resetScroll: false,
							search: (previous) => ({ ...previous, debugPayloadId }),
						}),
				}}
				settings={
					page && !operatorOnly
						? {
								groups: settingsGroups(data.user.operator),
								current: page,
								description: settingsPages[page].description,
							}
						: undefined
				}
				renderAccountMenu={(menu) => <UserMenu {...menu} />}
				onSignOut={async () => {
					closeDialogs();
					try {
						const response = await fetch("/api/auth/sign-out", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: "{}",
						});
						if (!response.ok)
							throw new Error(`Sign-out failed: ${response.status}`);
					} catch {
						// Still signed in; say so rather than showing a signed-out screen.
						notify(
							"Unable to sign out. Check your connection and try again.",
							"error",
						);
						return;
					}
					queryClient.removeQueries({ queryKey: bootstrapKey });
					session.retry();
				}}
			>
				{operatorOnly ? (
					<Navigate to="/app/settings/endpoint" replace />
				) : (
					children
				)}
				{dialogs.catalog ? (
					<Suspense fallback={null}>
						<CatalogDialog
							onClose={closeCatalog}
							onUnavailable={catalogUnavailable}
						/>
					</Suspense>
				) : null}
			</DashboardShell>
		</DashboardAppContext.Provider>
	);
}
