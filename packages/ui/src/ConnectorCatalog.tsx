import {
	MagnifyingGlassIcon,
	PlugsConnectedIcon,
	SquaresFourIcon,
	StarIcon,
	WarningCircleIcon,
	XIcon,
} from "@phosphor-icons/react";
import * as stylex from "@stylexjs/stylex";
import type { ConnectorClient } from "@toolstile/api/connector-client";
import {
	applyCatalogFields,
	type CatalogField,
	type ConnectorCatalogEntry,
	type ConnectorSearch,
	connectorCategories,
	matchCatalogEntry,
	searchConnectors,
} from "@toolstile/api/connectors";
import type {
	ConnectConnectorInput,
	ConnectionPreview,
	Snapshot,
} from "@toolstile/api/contract";
import {
	type FormEvent,
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import { Checkbox } from "./Checkbox";
import { ConnectorLogo } from "./ConnectorLogo";
import { controls } from "./Control.styles";
import { layout } from "./Layout.styles";
import { ModalFrame } from "./ModalFrame";
import { EmptyState } from "./Primitives";
import {
	connectionNeedsSignIn,
	connectionUnreachable,
	statusLabel,
} from "./status";
import {
	colors,
	elevation,
	geometry,
	size,
	space,
	text,
} from "./tokens.stylex";

// Hosts start browser sign-in after a catalog add with the same helper as the URL dialog.
export { leaveForSignIn, refreshOnReturn } from "./provider-sign-in";

type Created = Awaited<ReturnType<ConnectorClient["connectConnector"]>>;
type CatalogEntry = ConnectorCatalogEntry;
type Category = NonNullable<ConnectorSearch["category"]>;
/** What the grid lists: featured servers, every server, or one category. */
type View = "featured" | "all" | Category;
export type ConnectorCatalogProps = {
	api: ConnectorClient;
	scopeKey: string;
	connections: Snapshot["connections"];
	/** Asks to close the catalog; also called once a saved connection has been handed over. */
	onClose(): void;
	/** Leaves the catalog for the dialog that adds any server by its address. */
	onCustom(): void;
	/**
	 * Runs after a connection is saved, with the form still open and busy; the host shows what
	 * comes next. `isCurrent` turns false once the form closes, the scope changes or the catalog
	 * unmounts; check it after any wait and before leaving the page. Resolve true when the
	 * browser is leaving for the provider's sign-in, so the form stays busy until it does.
	 */
	onCreated(
		result: Created,
		isCurrent: () => boolean,
	): Promise<boolean | undefined>;
	connect(input: ConnectConnectorInput, fields: FormData): Promise<Created>;
	/** Optional extras for the connection form, such as a workspace's attachment target. */
	renderConnectionForm(
		props: Omit<ConnectorConnectionFormProps, "children">,
	): ReactNode;
};
const errorMessage = (error: unknown) =>
	error instanceof Error
		? error.message
		: "Unable to complete this request. Try again.";
const authLabel = {
	oauth: "Browser sign-in",
	bearer: "API key or access token",
	none: "No sign-in",
};
const viewLabel = (view: View) =>
	view === "featured"
		? "Featured"
		: view === "all"
			? "All MCP servers"
			: connectorCategories[view];

/**
 * The connector catalog as a dialog: sections and categories on the left, a searchable grid of
 * MCP servers on the right. Choosing a server opens its connection form above the catalog, and
 * the catalog closes once the host has the saved connection. Its search and section are dialog
 * state, never in the URL. Browsing does not contact upstream servers.
 */
export function ConnectorCatalog(props: ConnectorCatalogProps) {
	const { api, scopeKey } = props;
	const titleId = useId();
	const [state, setState] = useState<{
		key?: string;
		entries?: CatalogEntry[];
		error?: string;
	}>({});
	const [retry, setRetry] = useState(0);
	const [query, setQuery] = useState("");
	// Unset until the person picks a section: featured servers when the catalog has any.
	const [view, setView] = useState<View>();
	const [selection, setSelected] = useState<{
		entry: CatalogEntry;
		scopeKey: string;
		/** The catalog load the form opened in; another one means the scope changed. */
		generation: number;
		requestId: string;
		/** The connection exists; the form only resumes what comes next. */
		saved?: boolean;
	} | null>(null);
	// Saved connections by form request: a retry after the provider page continues, not re-adds.
	const saved = useRef(new Map<string, Created>());
	const activeScope = useRef(scopeKey);
	activeScope.current = scopeKey;
	const selected = selection?.scopeKey === scopeKey ? selection : null;
	const openForm = useRef(selected?.requestId);
	openForm.current = selected?.requestId;
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const fetchKey = JSON.stringify([scopeKey, retry]);
	const requestGeneration = useRef(0);
	const searchInput = useRef<HTMLInputElement>(null);
	const results = useRef<HTMLDivElement>(null);
	const grid = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const generation = ++requestGeneration.current;
		setState({ key: fetchKey });
		setSelected(null);
		const controller = new AbortController();
		api
			.connectorCatalog(undefined, { signal: controller.signal })
			.then((entries) => {
				if (
					requestGeneration.current === generation &&
					!controller.signal.aborted
				)
					setState({ key: fetchKey, entries });
			})
			.catch((error) => {
				if (
					requestGeneration.current === generation &&
					!controller.signal.aborted
				)
					setState({ key: fetchKey, error: errorMessage(error) });
			});
		return () => {
			controller.abort();
			// oxlint-disable-next-line react-hooks/exhaustive-deps -- requestGeneration is a request counter, not a DOM ref; bumping it in cleanup invalidates in-flight loads.
			++requestGeneration.current;
		};
	}, [api, fetchKey]);
	const current = state.key === fetchKey ? state : {};
	const entries = current.entries ?? [];
	const featuredCount = entries.filter((entry) => entry.featured).length;
	const picked = view ?? (featuredCount ? "featured" : "all");
	const search = query.trim();
	// A search looks through every server; clearing it returns to the featured ones.
	const active: View = search && picked === "featured" ? "all" : picked;
	const category =
		active === "featured" || active === "all" ? undefined : active;
	const matches = searchConnectors(entries, {
		query: search || undefined,
		category,
	});
	const shown =
		active === "featured" ? matches.filter((entry) => entry.featured) : matches;
	const categoryCounts = Object.keys(connectorCategories)
		.map((key) => ({
			key: key as Category,
			count: entries.filter((entry) =>
				entry.categories.includes(key as Category),
			).length,
		}))
		.filter(({ count }) => count);
	// Display only: a connection belongs to the entry its URL display-matches.
	const connected = new Map<string, Snapshot["connections"]>();
	for (const connection of props.connections) {
		const match = matchCatalogEntry(entries, connection.url);
		if (match)
			connected.set(match.slug, [
				...(connected.get(match.slug) ?? []),
				connection,
			]);
	}
	const open = (entry: CatalogEntry) =>
		setSelected({
			entry,
			scopeKey,
			generation: requestGeneration.current,
			requestId: crypto.randomUUID(),
		});
	const choose = (next: View) => {
		setView(next);
		// Featured is a starting point, not a search scope.
		if (next === "featured") setQuery("");
		results.current?.scrollTo({ top: 0 });
	};
	// Closes first, so focus is back on the catalog's opener when the URL dialog records it.
	const custom = () => {
		flushSync(props.onClose);
		props.onCustom();
	};
	const tiles = () =>
		Array.from(
			grid.current?.querySelectorAll<HTMLElement>("[data-catalog-tile]") ?? [],
		);
	// Arrow keys move through the grid row by row; up from the first row returns to search.
	function onTileKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
		const items = tiles();
		const index = items.indexOf(event.currentTarget);
		if (index < 0 || event.altKey || event.metaKey || event.ctrlKey) return;
		const columns = grid.current
			? getComputedStyle(grid.current)
					.gridTemplateColumns.split(" ")
					.filter(Boolean).length || 1
			: 1;
		const next = {
			ArrowRight: index + 1,
			ArrowLeft: index - 1,
			ArrowDown: index + columns,
			ArrowUp: index - columns,
			Home: 0,
			End: items.length - 1,
		}[event.key];
		if (next === undefined) return;
		event.preventDefault();
		if (next < 0 && event.key === "ArrowUp") searchInput.current?.focus();
		// The last row has no tile below it; focus stays put.
		else if (next >= items.length && event.key === "ArrowDown") return;
		else items[Math.max(0, Math.min(next, items.length - 1))]?.focus();
	}
	const renderTile = (entry: CatalogEntry) => {
		const saved = connected.get(entry.slug) ?? [];
		const count = saved.length;
		// Saved but not signed in yet is not connected; the label matches the connections list.
		const pending = saved.filter(connectionNeedsSignIn).length;
		const status =
			count === 0
				? ""
				: count === 1
					? pending
						? statusLabel("authentication required")
						: "Connected"
					: pending
						? `${pending} of ${count} need sign-in`
						: `${count} connected`;
		return (
			<button
				key={entry.slug}
				type="button"
				data-catalog-tile=""
				title={entry.description}
				aria-label={
					count
						? `${entry.name}, ${status}. Add another account`
						: `Connect ${entry.name}`
				}
				{...stylex.props(s.tile)}
				onClick={() => open(entry)}
				onKeyDown={onTileKeyDown}
			>
				<ConnectorLogo logoUrl={entry.logoUrl} size={44} />
				<span {...stylex.props(s.tileName)}>{entry.name}</span>
				{count ? (
					<span {...stylex.props(s.tileStatus)}>
						<span
							aria-hidden="true"
							{...stylex.props(
								s.statusDot,
								pending === count && s.statusDotPending,
							)}
						/>
						{status}
					</span>
				) : null}
			</button>
		);
	};
	const navItem = (
		key: View,
		label: string,
		count: number,
		icon?: ReactNode,
	) => (
		<button
			key={key}
			type="button"
			aria-pressed={active === key}
			{...stylex.props(s.navItem, active === key && s.navSelected)}
			onClick={() => choose(key)}
		>
			{icon}
			<span {...stylex.props(s.navLabel)}>{label}</span>
			<span {...stylex.props(s.navCount)}>{count}</span>
		</button>
	);
	return (
		<ModalFrame labelledBy={titleId} width="xl" onClose={props.onClose}>
			<div {...stylex.props(s.card)}>
				<h2 id={titleId} {...stylex.props(layout.visuallyHidden)}>
					Add an MCP connection
				</h2>
				<div {...stylex.props(s.sidebar)}>
					<p {...stylex.props(s.sidebarTitle)}>
						MCP servers
						{current.entries ? (
							<span {...stylex.props(s.navCount)}>{entries.length}</span>
						) : null}
					</p>
					{current.entries ? (
						<nav aria-label="Catalog sections" {...stylex.props(s.nav)}>
							{featuredCount
								? navItem(
										"featured",
										"Featured",
										featuredCount,
										<StarIcon
											size={16}
											aria-hidden="true"
											{...stylex.props(s.navIcon)}
										/>,
									)
								: null}
							{navItem(
								"all",
								"All",
								entries.length,
								<SquaresFourIcon
									size={16}
									aria-hidden="true"
									{...stylex.props(s.navIcon)}
								/>,
							)}
							{categoryCounts.length ? (
								<p {...stylex.props(s.navHeading)}>Categories</p>
							) : null}
							{categoryCounts.map(({ key, count }) =>
								navItem(key, connectorCategories[key], count),
							)}
						</nav>
					) : null}
					<button
						type="button"
						{...stylex.props(s.navItem, s.custom)}
						onClick={custom}
					>
						<PlugsConnectedIcon
							size={16}
							aria-hidden="true"
							{...stylex.props(s.navIcon)}
						/>
						<span {...stylex.props(s.navLabel)}>Custom URL</span>
					</button>
				</div>
				<div {...stylex.props(s.main)}>
					<div {...stylex.props(s.header)}>
						<label {...stylex.props(s.search)}>
							<span {...stylex.props(layout.visuallyHidden)}>
								Search MCP servers
							</span>
							<MagnifyingGlassIcon
								aria-hidden="true"
								size={18}
								{...stylex.props(s.searchIcon)}
							/>
							<input
								ref={searchInput}
								data-autofocus
								type="search"
								value={query}
								placeholder="Search MCP servers or tasks, like issue tracking"
								autoComplete="off"
								spellCheck={false}
								{...stylex.props(controls.input, s.searchInput)}
								onChange={(event) => setQuery(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape" && query) {
										// Clears the search first; the next Escape closes the dialog.
										event.preventDefault();
										setQuery("");
									} else if (event.key === "ArrowDown" && shown.length) {
										event.preventDefault();
										tiles()[0]?.focus();
									} else if (
										event.key === "Enter" &&
										search &&
										shown[0] &&
										!event.nativeEvent.isComposing
									) {
										event.preventDefault();
										open(shown[0]);
									}
								}}
							/>
						</label>
						{query ? (
							<button
								type="button"
								aria-label="Clear search"
								{...stylex.props(
									controls.button,
									controls.small,
									controls.quiet,
									controls.iconOnly,
								)}
								onClick={() => {
									setQuery("");
									searchInput.current?.focus();
								}}
							>
								<XIcon size={14} aria-hidden="true" />
							</button>
						) : null}
						<button
							type="button"
							aria-label="Close dialog"
							{...stylex.props(
								controls.button,
								controls.quiet,
								controls.iconOnly,
							)}
							onClick={props.onClose}
						>
							<XIcon size={18} />
						</button>
					</div>
					<div ref={results} {...stylex.props(s.results)}>
						{current.error ? (
							<div role="alert">
								<EmptyState
									icon={WarningCircleIcon}
									title="Catalog unavailable"
									action={
										<button
											type="button"
											{...stylex.props(controls.button)}
											onClick={() => setRetry((value) => value + 1)}
										>
											Try again
										</button>
									}
								>
									{current.error}
								</EmptyState>
							</div>
						) : !current.entries ? (
							<p role="status" {...stylex.props(s.muted, s.loading)}>
								Loading MCP servers…
							</p>
						) : shown.length ? (
							<section aria-label={viewLabel(active)}>
								<h3 {...stylex.props(s.resultsTitle)}>
									{search
										? `${viewLabel(active)} matching “${search}”`
										: viewLabel(active)}
									<span {...stylex.props(s.navCount, s.resultsCount)}>
										{shown.length}
									</span>
								</h3>
								<div ref={grid} {...stylex.props(s.grid)}>
									{shown.map(renderTile)}
								</div>
							</section>
						) : (
							<EmptyState
								icon={MagnifyingGlassIcon}
								title={
									search
										? `No MCP servers match “${search}”`
										: "No MCP servers here"
								}
								action={
									<div {...stylex.props(s.emptyActions)}>
										{search ? (
											<button
												type="button"
												{...stylex.props(controls.button)}
												onClick={() => {
													setQuery("");
													searchInput.current?.focus();
												}}
											>
												Clear search
											</button>
										) : null}
										<button
											type="button"
											{...stylex.props(controls.button)}
											onClick={custom}
										>
											Add custom URL
										</button>
									</div>
								}
							>
								Try another server name or task. If the server is not listed,
								add it by its URL.
							</EmptyState>
						)}
						<p aria-live="polite" {...stylex.props(layout.visuallyHidden)}>
							{search && current.entries
								? `${shown.length} ${shown.length === 1 ? "MCP server" : "MCP servers"}`
								: ""}
						</p>
					</div>
					<p aria-hidden="true" {...stylex.props(s.keys)}>
						<span>
							<kbd {...stylex.props(s.kbd)}>↑↓</kbd> navigate
						</span>
						<span>
							<kbd {...stylex.props(s.kbd)}>↵</kbd> connect
						</span>
						<span>
							<kbd {...stylex.props(s.kbd)}>esc</kbd> close
						</span>
					</p>
				</div>
			</div>
			{selected &&
				props.renderConnectionForm({
					definition: selected.entry,
					requestId: selected.requestId,
					saved: !!selected.saved,
					preview: (url) => api.previewConnection({ url }),
					onClose: () => setSelected(null),
					onSubmit: async (input, fields) => {
						// The form and scope it opened in; any change since then cancels what follows.
						const isCurrent = () =>
							mounted.current &&
							openForm.current === selected.requestId &&
							selected.generation === requestGeneration.current &&
							selected.scopeKey === activeScope.current;
						if (!isCurrent()) return;
						const { requestId } = selected;
						let result = saved.current.get(requestId);
						if (!result) {
							result = await props.connect(input, fields);
							saved.current.set(requestId, result);
							// From here the form only resumes; changing the connection happens on the list.
							setSelected((now) =>
								now?.requestId === requestId ? { ...now, saved: true } : now,
							);
						}
						if (!isCurrent()) return;
						// Browser sign-in starts from here; the form stays busy until the page leaves.
						if (await props.onCreated(result, isCurrent)) return true;
						if (!isCurrent()) return;
						setSelected(null);
						props.onClose();
					},
				})}
		</ModalFrame>
	);
}

export type ConnectorConnectionFormProps = {
	definition: CatalogEntry;
	/** One per form: every retry sends it again, so a save whose answer was lost replays. */
	requestId: string;
	/**
	 * The connection from this form exists (its sign-in may not). The form is locked and only
	 * continues to what comes next, or closes; changes happen on the connections list.
	 */
	saved?: boolean;
	/** Discovery for the catalog address; saves nothing. */
	preview(url: string): Promise<ConnectionPreview>;
	onClose(): void;
	/** Saves the connection; resolves true when the browser is leaving for the provider. */
	onSubmit(
		input: ConnectConnectorInput,
		fields: FormData,
	): Promise<boolean | undefined>;
	/**
	 * Host extras shown above the settings, such as a workspace's attachment target. A function
	 * receives the address the settings build (null while a setting is invalid) and whether the
	 * form is locked: submitting, or already saved. Locked extras must not change.
	 */
	children?:
		| ReactNode
		| ((address: string | null, locked: boolean) => ReactNode);
};
type AuthMethod = keyof typeof authLabel;
/**
 * The sign-in choices an entry offers, its first method first. An entry whose first method is no
 * sign-in and that also accepts a key offers one choice with an optional key field.
 */
function signInChoices(methods: readonly AuthMethod[]) {
	return methods[0] === "none"
		? methods.filter((method) => method !== "bearer")
		: [...methods];
}
const switchLabel: Record<AuthMethod, string> = {
	oauth: "Use browser sign-in instead",
	bearer: "Use an API key instead",
	none: "Connect without sign-in instead",
};
function buildAddress(
	definition: CatalogEntry,
	values: Record<string, string>,
) {
	try {
		return applyCatalogFields(definition.endpoint, definition.fields, values);
	} catch {
		return null;
	}
}
type Attempt = {
	url: string;
	method: AuthMethod;
	transport: ConnectConnectorInput["transport"];
};
/**
 * Connecting a catalog entry: the person's settings are applied to the catalog address, and one
 * submit checks that address and saves exactly it. The address and sign-in methods come only
 * from the catalog; any other address or method is added through Custom URL.
 */
export function ConnectorConnectionForm({
	definition,
	requestId,
	saved = false,
	preview,
	onClose,
	onSubmit,
	children,
}: ConnectorConnectionFormProps) {
	const choices = signInChoices(definition.authMethods);
	const [method, setMethod] = useState<AuthMethod>(choices[0]);
	// Where the entry works without sign-in first, a key it accepts is optional.
	const keyField =
		method === "bearer"
			? "required"
			: method === "none" &&
				  definition.authMethods[0] === "none" &&
				  definition.authMethods.includes("bearer")
				? "optional"
				: null;
	const [values, setValues] = useState<Record<string, string>>({});
	const address = buildAddress(definition, values);
	const [phase, setPhase] = useState<"checking" | "saving" | "leaving" | null>(
			null,
		),
		[error, setError] = useState("");
	const busyRef = useRef(false);
	// A save was sent for this address and method; a retry repeats it without checking again.
	const attempted = useRef<Attempt | null>(null);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		// Back from the provider restores this page from the cache; the form is usable again.
		const onShow = (event: PageTransitionEvent) => {
			if (event.persisted) setPhase((now) => (now === "leaving" ? null : now));
		};
		window.addEventListener("pageshow", onShow);
		return () => {
			mounted.current = false;
			window.removeEventListener("pageshow", onShow);
		};
	}, []);
	const busy = phase !== null;
	// Submitting, or saved: the inputs that made the connection no longer change.
	const locked = busy || saved;
	function setField(name: string, value: string) {
		setValues({ ...values, [name]: value });
		setError("");
	}
	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busyRef.current) return;
		const form = event.currentTarget,
			data = new FormData(form);
		let url: string;
		try {
			url = applyCatalogFields(definition.endpoint, definition.fields, values);
		} catch (problem) {
			setError(errorMessage(problem));
			return;
		}
		const apiKey = keyField ? String(data.get("apiKey") ?? "").trim() : "";
		busyRef.current = true;
		setError("");
		let leaving = false;
		try {
			const previous = attempted.current;
			let transport: ConnectConnectorInput["transport"];
			if (
				previous &&
				(saved || (previous.url === url && previous.method === method))
			)
				transport = previous.transport;
			else {
				setPhase("checking");
				// Without the key a server may refuse or hide; with one, the save's own check decides.
				const found = await preview(url).catch((problem) => {
					if (apiKey) return null;
					throw problem;
				});
				if (!mounted.current) return;
				if (found && found.url !== url) {
					setError(
						`${definition.name}'s catalog address did not respond as an MCP server. To use another address, add it with Custom URL.`,
					);
					return;
				}
				if (found && connectionUnreachable(found.status) && !apiKey) {
					setError(
						`Toolstile could not reach ${definition.name}'s MCP server. Check the values you entered and try again. Nothing was saved.`,
					);
					return;
				}
				transport =
					found && !connectionUnreachable(found.status)
						? found.transport
						: undefined;
			}
			attempted.current = { url, method, transport };
			setPhase("saving");
			leaving = !!(await onSubmit(
				{
					requestId,
					url,
					authentication: method === "oauth" ? "oauth" : "headers",
					...(transport ? { transport } : {}),
					headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
					label: definition.name,
					suggestionId: definition.slug,
				},
				data,
			));
		} catch (error) {
			if (mounted.current) setError(errorMessage(error));
		} finally {
			busyRef.current = false;
			if (mounted.current) setPhase(leaving ? "leaving" : null);
		}
	}
	const description =
		method === "oauth"
			? "Toolstile checks the server, then opens the provider so you can sign in."
			: "Toolstile checks the server and adds the connection.";
	return (
		<ModalFrame
			title={`Connect ${definition.name}`}
			description={description}
			onClose={() => {
				if (!busyRef.current) onClose();
			}}
		>
			<form onSubmit={submit} {...stylex.props(s.stack)}>
				<div {...stylex.props(s.identity)}>
					<ConnectorLogo logoUrl={definition.logoUrl} eager />
					<p {...stylex.props(s.muted)}>{definition.requirements}</p>
				</div>
				{typeof children === "function" ? children(address, locked) : children}
				<ConnectorConfigurationFields
					fields={definition.fields}
					values={values}
					disabled={locked}
					onChange={setField}
				/>
				<div {...stylex.props(s.signIn)}>
					<p {...stylex.props(s.muted)}>
						Sign-in: {authLabel[method]}
						{keyField === "optional" && " or API key"}
					</p>
					{!saved &&
						choices
							.filter((choice) => choice !== method)
							.map((choice) => (
								<button
									key={choice}
									type="button"
									disabled={busy}
									{...stylex.props(s.textButton, s.switchMethod)}
									onClick={() => {
										setMethod(choice);
										setError("");
									}}
								>
									{switchLabel[choice]}
								</button>
							))}
				</div>
				{keyField && !saved && (
					<label {...stylex.props(controls.label)}>
						{keyField === "optional"
							? "API key (optional)"
							: "API key or access token"}
						<input
							{...stylex.props(controls.input)}
							name="apiKey"
							type="password"
							required={keyField === "required"}
							readOnly={busy}
							maxLength={4096}
							autoComplete="off"
							data-ph-no-capture
						/>
						{keyField === "optional" && (
							<span {...stylex.props(s.muted)}>
								Leave empty to connect without one.
							</span>
						)}
					</label>
				)}
				<p {...stylex.props(s.muted)}>
					Server address{" "}
					<code {...stylex.props(s.address)}>
						{address ?? definition.endpoint}
					</code>
				</p>
				{definition.setupNotice && (
					<p {...stylex.props(s.muted)}>{definition.setupNotice}</p>
				)}
				{saved && (
					<p role="status" {...stylex.props(s.paragraph)}>
						{method === "oauth"
							? `${definition.name} is saved and needs sign-in. Continue to sign in, or close and sign in later from MCP connections.`
							: `${definition.name} is saved. Change its settings or key from MCP connections.`}
					</p>
				)}
				{error && (
					<p role="alert" {...stylex.props(controls.error)}>
						{error}
					</p>
				)}
				<p {...stylex.props(s.muted)}>This does not grant agent access.</p>
				<div {...stylex.props(s.actions)}>
					<button
						type="button"
						disabled={busy && phase !== "leaving"}
						{...stylex.props(controls.button)}
						onClick={onClose}
					>
						{saved ? "Close" : "Cancel"}
					</button>
					<button
						type="submit"
						disabled={busy}
						{...stylex.props(controls.button, controls.primary)}
					>
						{phase === "checking"
							? "Checking…"
							: phase === "saving" || phase === "leaving"
								? method === "oauth"
									? "Opening provider…"
									: "Adding…"
								: method === "oauth"
									? "Continue to sign in"
									: saved
										? "Finish"
										: "Add connection"}
					</button>
				</div>
			</form>
		</ModalFrame>
	);
}

// Matches ModalFrame: phones and small tablets get the compact frame.
const touch = "@media (max-width: 760px)";
const coarse = "@media (pointer: coarse)";
const s = stylex.create({
	// The catalog card: sections on the left, search and the server grid on the right. A fixed
	// height keeps the dialog still while the grid's contents change.
	card: {
		display: "grid",
		gridTemplateColumns: {
			default: "232px minmax(0, 1fr)",
			[touch]: "minmax(0, 1fr)",
		},
		gridTemplateRows: {
			default: "minmax(0, 1fr)",
			[touch]: "auto minmax(0, 1fr)",
		},
		height: {
			default: "min(640px, calc(100dvh - 48px))",
			[touch]: "calc(100dvh - 24px)",
		},
		overflow: "hidden",
		backgroundColor: colors.popover,
		color: colors.text,
		borderRadius: geometry.cornerDialog,
		boxShadow: elevation.high,
		fontFamily: geometry.fontSans,
	},
	// A column of sections; on phones a strip of chips that scrolls sideways above the search.
	sidebar: {
		display: "flex",
		flexDirection: { default: "column", [touch]: "row" },
		alignItems: { default: "stretch", [touch]: "center" },
		gap: { default: space.s0_5, [touch]: space.s1 },
		minWidth: 0,
		minHeight: 0,
		padding: { default: space.s3, [touch]: space.s2 },
		overflowX: { default: "hidden", [touch]: "auto" },
		overflowY: { default: "auto", [touch]: "hidden" },
		overscrollBehavior: "contain",
		scrollbarWidth: { default: "thin", [touch]: "none" },
		backgroundColor: colors.sidebarSurface,
		boxShadow: {
			default: `inset -1px 0 0 ${colors.line}`,
			[touch]: `inset 0 -1px 0 ${colors.line}`,
		},
	},
	sidebarTitle: {
		display: { default: "flex", [touch]: "none" },
		alignItems: "baseline",
		justifyContent: "space-between",
		gap: space.s2,
		margin: 0,
		paddingBlock: space.s1,
		paddingInline: space.s3,
		marginBlockEnd: space.s1,
		fontSize: text.sectionTitle,
		lineHeight: text.sectionTitleLeading,
		fontWeight: 500,
	},
	nav: {
		display: { default: "flex", [touch]: "contents" },
		flexDirection: "column",
		gap: space.s0_5,
	},
	navHeading: {
		display: { default: "block", [touch]: "none" },
		margin: 0,
		marginBlockStart: space.s3,
		paddingBlock: space.s1,
		paddingInline: space.s3,
		boxShadow: `inset 0 1px 0 ${colors.line}`,
		paddingBlockStart: space.s3,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontWeight: 500,
	},
	navItem: {
		display: "flex",
		alignItems: "center",
		gap: space.s2,
		flexShrink: 0,
		minHeight: size.control,
		paddingBlock: space.s1,
		paddingInline: space.s3,
		borderWidth: 0,
		borderRadius: geometry.cornerInset,
		backgroundColor: {
			default: "transparent",
			":hover": colors.hoverOverlay,
			":focus-visible": colors.hoverOverlay,
		},
		color: colors.text,
		fontFamily: geometry.fontSans,
		fontSize: text.body,
		lineHeight: text.bodyLeading,
		textAlign: "start",
		whiteSpace: "nowrap",
		cursor: "pointer",
		outline: "none",
	},
	navSelected: {
		backgroundColor: {
			default: colors.navSelected,
			":hover": colors.navSelected,
			":focus-visible": colors.navSelected,
		},
		color: colors.action,
		fontWeight: 500,
	},
	navIcon: { flexShrink: 0 },
	navLabel: {
		flexGrow: 1,
		minWidth: 0,
		overflow: "hidden",
		textOverflow: "ellipsis",
	},
	navCount: {
		flexShrink: 0,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontWeight: 400,
		fontVariantNumeric: "tabular-nums",
	},
	// Pinned to the bottom of the column; the last chip on phones.
	custom: {
		marginBlockStart: { default: "auto", [touch]: 0 },
		color: {
			default: colors.muted,
			":hover": colors.text,
			":focus-visible": colors.text,
		},
	},
	main: {
		display: "flex",
		flexDirection: "column",
		minWidth: 0,
		minHeight: 0,
	},
	header: {
		display: "flex",
		alignItems: "center",
		gap: space.s2,
		paddingBlock: space.s3,
		paddingInlineStart: { default: space.s4, [touch]: space.s3 },
		paddingInlineEnd: space.s3,
		boxShadow: `inset 0 -1px 0 ${colors.line}`,
	},
	search: {
		position: "relative",
		display: "flex",
		alignItems: "center",
		flexGrow: 1,
		minWidth: 0,
		color: colors.muted,
	},
	searchIcon: {
		position: "absolute",
		insetInlineStart: space.s3,
		pointerEvents: "none",
	},
	searchInput: {
		width: "100%",
		minWidth: 0,
		height: { default: 40, [coarse]: 44 },
		minHeight: { default: 40, [coarse]: 44 },
		paddingInlineStart: space.s10,
		"::-webkit-search-cancel-button": { display: "none" },
	},
	results: {
		flexGrow: 1,
		minHeight: 0,
		overflowY: "auto",
		overscrollBehavior: "contain",
		paddingBlock: space.s3,
		paddingInline: { default: space.s4, [touch]: space.s3 },
	},
	loading: { padding: space.s2 },
	resultsTitle: {
		display: "flex",
		alignItems: "baseline",
		gap: 6,
		margin: 0,
		marginBlockEnd: space.s2,
		paddingInline: space.s1,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontWeight: 500,
		overflowWrap: "anywhere",
	},
	resultsCount: { opacity: 0.75 },
	grid: {
		display: "grid",
		gridTemplateColumns: {
			default: "repeat(auto-fill, minmax(132px, 1fr))",
			[touch]: "repeat(auto-fill, minmax(104px, 1fr))",
		},
		gap: space.s1,
	},
	// A logo above the server's name; the whole tile is the button.
	tile: {
		display: "flex",
		flexDirection: "column",
		alignItems: "center",
		gap: space.s2,
		minWidth: 0,
		paddingBlock: space.s3,
		paddingInline: space.s2,
		borderWidth: 0,
		borderRadius: geometry.cornerInset,
		backgroundColor: {
			default: "transparent",
			":hover": colors.hoverOverlay,
			":focus-visible": colors.hoverOverlay,
		},
		color: colors.text,
		fontFamily: geometry.fontSans,
		fontSize: text.body,
		lineHeight: "18px",
		textAlign: "center",
		cursor: "pointer",
		outline: "none",
	},
	// Two lines at most; the description is in the tile's title.
	tileName: {
		maxWidth: "100%",
		overflowWrap: "anywhere",
		display: "-webkit-box",
		WebkitBoxOrient: "vertical",
		WebkitLineClamp: 2,
		overflow: "hidden",
	},
	// Matches StatusBadge: a semantic dot beside plain text.
	tileStatus: {
		display: "inline-flex",
		alignItems: "center",
		gap: 6,
		maxWidth: "100%",
		marginBlockStart: -4,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		whiteSpace: "nowrap",
		overflow: "hidden",
		textOverflow: "ellipsis",
	},
	statusDot: {
		flexShrink: 0,
		width: 6,
		height: 6,
		borderRadius: 999,
		backgroundColor: colors.good,
	},
	statusDotPending: { backgroundColor: colors.action },
	emptyActions: {
		display: "flex",
		flexWrap: "wrap",
		justifyContent: "center",
		gap: space.s2,
	},
	// Keyboard hints; pointer-only screens have no keyboard to hint at.
	keys: {
		display: { default: "flex", [coarse]: "none", [touch]: "none" },
		justifyContent: "center",
		gap: space.s4,
		margin: 0,
		paddingBlock: space.s2,
		boxShadow: `inset 0 1px 0 ${colors.line}`,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
	},
	kbd: {
		marginInlineEnd: space.s1,
		paddingInline: space.s1,
		borderRadius: geometry.cornerSmall,
		backgroundColor: colors.insetTint,
		fontFamily: geometry.fontMono,
		fontSize: text.meta,
	},
	stack: {
		display: "flex",
		flexDirection: "column",
		gap: space.s4,
		minWidth: 0,
	},
	identity: {
		display: "flex",
		alignItems: "center",
		gap: space.s3,
		minWidth: 0,
	},
	textButton: {
		padding: 0,
		borderWidth: 0,
		backgroundColor: "transparent",
		color: colors.action,
		fontFamily: "inherit",
		fontWeight: 500,
		cursor: "pointer",
		textDecoration: {
			default: "none",
			":hover": "underline",
			":focus-visible": "underline",
		},
	},
	paragraph: { margin: 0, overflowWrap: "anywhere" },
	muted: {
		fontWeight: 400,
		margin: 0,
		color: colors.muted,
		fontSize: text.body,
		lineHeight: text.bodyLeading,
		overflowWrap: "anywhere",
	},
	address: {
		fontFamily: geometry.fontMono,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		color: colors.text,
		overflowWrap: "anywhere",
	},
	signIn: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "baseline",
		columnGap: space.s3,
		rowGap: space.s1,
	},
	switchMethod: {
		fontSize: text.body,
		lineHeight: text.bodyLeading,
	},
	actions: {
		display: "flex",
		justifyContent: "flex-end",
		gap: space.s2,
		flexWrap: "wrap",
	},
});

/** Catalog settings; each value becomes one query parameter of the address. */
function ConnectorConfigurationFields({
	fields,
	values,
	disabled,
	onChange,
}: {
	fields: readonly CatalogField[];
	values: Record<string, string>;
	disabled: boolean;
	onChange(name: string, value: string): void;
}) {
	const prefix = useId();
	return (
		<>
			{fields.map((field) => (
				<label
					key={field.name}
					htmlFor={`${prefix}-${field.name}`}
					{...stylex.props(controls.label)}
				>
					{field.label}
					{field.kind === "boolean" ? (
						<Checkbox
							id={`${prefix}-${field.name}`}
							checked={values[field.name] === "true"}
							disabled={disabled}
							onCheckedChange={(value) =>
								onChange(field.name, value ? "true" : "")
							}
						/>
					) : (
						<input
							id={`${prefix}-${field.name}`}
							value={values[field.name] ?? ""}
							onChange={(event) => onChange(field.name, event.target.value)}
							readOnly={disabled}
							required={field.required}
							maxLength={field.kind === "identifier" ? 128 : 200}
							autoComplete="off"
							autoCapitalize="off"
							spellCheck={false}
							{...stylex.props(controls.input)}
						/>
					)}
					<span {...stylex.props(s.muted)}>{field.help}</span>
				</label>
			))}
		</>
	);
}
