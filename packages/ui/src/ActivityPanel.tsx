import {
	ClockCounterClockwiseIcon,
	MagnifyingGlassIcon,
} from "@phosphor-icons/react";
import * as stylex from "@stylexjs/stylex";
import type { ManagementClient } from "@toolstile/api/client";
import type { ActivityOutcomeFilter, Snapshot } from "@toolstile/api/contract";
import { Fragment, useEffect, useRef, useState } from "react";
import { controls } from "./Control.styles";
import { dashboardStyles as styles } from "./Dashboard.styles";
import { DebugPanel } from "./DebugPanel";
import { formatFullDate } from "./format";
import { layout } from "./Layout.styles";
import { EmptyState, Pagination, Tabs } from "./Primitives";
import { StatusBadge, type StatusTone } from "./StatusBadge";
import { colors, elevation, geometry, space, text } from "./tokens.stylex";

/** Activity page view from validated URL search parameters. */
export interface ActivityView {
	tab?: "debug";
	outcome?: ActivityOutcomeFilter;
	query?: string;
	page?: number;
	/** `all` also lists requests the dashboard made, such as checks; absent lists agents' only. */
	source?: "all";
	/** The request to show: its page opens and its row is marked and scrolled into view. */
	request?: string;
}
const ACTIVITY_PAGE_SIZE = 25;
/** Requests at or above this duration get a small amber dot. */
const SLOW_MS = 10_000;

/** Activity outcomes as badges; unknown outcomes keep their recorded text. */
const outcomes: Record<string, { label: string; tone: StatusTone }> = {
	forwarded: { label: "Forwarded", tone: "good" },
	denied: { label: "Denied", tone: "bad" },
	upstream_error: { label: "Upstream error", tone: "bad" },
	error: { label: "Error", tone: "bad" },
	approval_required: { label: "Needs approval", tone: "action" },
	unreviewed: { label: "Held for review", tone: "warning" },
};
/** Refused by access rules, including a tool held until its changed definition is reviewed. */
const refused = (outcome: string) =>
	outcome === "denied" || outcome === "unreviewed";
const filters: {
	id: ActivityOutcomeFilter | "all";
	label: string;
	matches(outcome: string): boolean;
}[] = [
	{ id: "all", label: "All", matches: () => true },
	{
		id: "forwarded",
		label: "Forwarded",
		matches: (outcome) => outcome === "forwarded",
	},
	{ id: "denied", label: "Denied", matches: refused },
	{
		id: "errors",
		label: "Errors",
		matches: (outcome) => outcome === "upstream_error" || outcome === "error",
	},
	{
		id: "approval",
		label: "Needs approval",
		matches: (outcome) => outcome === "approval_required",
	},
];
function OutcomeBadge({ outcome }: { outcome: string }) {
	const known = outcomes[outcome];
	return (
		<StatusBadge status={outcome} tone={known?.tone ?? "neutral"}>
			{known?.label ?? outcome.replaceAll("_", " ")}
		</StatusBadge>
	);
}

const clock = new Intl.DateTimeFormat(undefined, {
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hourCycle: "h23",
});
const day = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
});
/** A log reads by clock time; the day is its group row, and the full date shows on hover. */
function Timestamp({ value }: { value: string }) {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return <span>—</span>;
	return (
		<time
			dateTime={date.toISOString()}
			title={formatFullDate(date)}
			{...stylex.props(local.time)}
		>
			{clock.format(date)}
		</time>
	);
}
/** The day group a request belongs to: Today, Yesterday, or its date. */
function dayLabel(value: string) {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "Unknown date";
	const start = (d: Date) =>
		new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const days = Math.round((start(new Date()) - start(date)) / 86_400_000);
	if (days === 0) return "Today";
	if (days === 1) return "Yesterday";
	return day.format(date);
}
function formatDuration(ms: number) {
	if (ms < 1000) return `${ms} ms`;
	return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

/**
 * Figures over the loaded recent requests, so the summary never claims more than it shows.
 * They complement the outcome filter, whose counts are on its own segments.
 */
function ActivitySummary({ activity }: { activity: Snapshot["activity"] }) {
	const durations = activity
		.map((entry) => entry.durationMs)
		.sort((a, b) => a - b);
	const p95 =
		durations[Math.max(0, Math.ceil(durations.length * 0.95) - 1)] ?? 0;
	const errors = activity.filter(
		(entry) => entry.outcome === "error" || entry.outcome === "upstream_error",
	).length;
	const forwarded = activity.filter(
		(entry) => entry.outcome === "forwarded",
	).length;
	const rate = activity.length
		? Math.round((forwarded / activity.length) * 100)
		: 0;
	const items = [
		{ label: "Recent requests", value: activity.length.toLocaleString() },
		{ label: "Success rate", value: `${rate}%` },
		{ label: "p95 duration", value: formatDuration(p95) },
		{ label: "Errors", value: errors.toLocaleString() },
	];
	return (
		<dl
			aria-label={`Across the ${activity.length} most recent requests`}
			title={`Across the ${activity.length} most recent requests`}
			{...stylex.props(local.stats)}
		>
			{items.map((item) => (
				<div key={item.label} {...stylex.props(local.stat)}>
					<dt {...stylex.props(local.statLabel)}>{item.label}</dt>
					<dd {...stylex.props(local.statValue)}>{item.value}</dd>
				</div>
			))}
		</dl>
	);
}

/** The source filter: agents' own requests, or those plus the dashboard's checks. */
const sources = [
	{ id: "agents", label: "Agents" },
	{ id: "all", label: "All" },
] as const;

/**
 * Activity page: recent requests with source and outcome filters, search and pages, and debug
 * capture in its own tab. The view lives in the URL. Requests the dashboard made, such as
 * connection checks, are hidden unless the view asks for all sources.
 */
export function ActivityPanel({
	data,
	api,
	pending = false,
	view,
	onViewChange,
	debug,
	onNavigate,
}: {
	data: Snapshot;
	api: ManagementClient;
	/** The host is still loading this scope: `data` and `api` may belong to the previous one. */
	pending?: boolean;
	view: ActivityView;
	/** `replace` is set while typing a search so each keystroke does not add history. */
	onViewChange(view: ActivityView, replace?: boolean): void;
	debug?: { selectedPayloadId?: string; onSelectPayload(id?: string): void };
	onNavigate(section: string): void;
}) {
	const tab = debug && view.tab === "debug" ? "debug" : "requests";
	const outcome = view.outcome ?? "all";
	const query = view.query ?? "";
	const needle = query.trim().toLowerCase();
	const filter = filters.find((item) => item.id === outcome) ?? filters[0];
	// While the scope loads, the rows and the client can still belong to another workspace, so
	// the link is not matched, read, highlighted or scrolled to until it settles.
	const request = pending ? undefined : view.request;
	const loaded =
		!!request && data.activity.some((entry) => entry.id === request);
	// Only recent requests are loaded; a linked older one is read on its own, once per client
	// and id. The host replaces the client when the workspace changes, so an answer read for an
	// earlier workspace is neither shown nor reused. Retry starts the read again.
	const [linked, setLinked] = useState<{
		api: ManagementClient;
		id: string;
		entry: Snapshot["activity"][number] | null;
		failed: boolean;
	}>();
	const [attempt, setAttempt] = useState(0);
	const lookup = useRef<
		{ api: ManagementClient; id: string; attempt: number } | undefined
	>(undefined);
	useEffect(() => {
		const id = request;
		if (!id || loaded) return;
		const last = lookup.current;
		if (last && last.api === api && last.id === id && last.attempt === attempt)
			return;
		const mine = { api, id, attempt };
		lookup.current = mine;
		const settle = (
			entry: Snapshot["activity"][number] | null,
			failed: boolean,
		) => {
			if (lookup.current === mine) setLinked({ api, id, entry, failed });
		};
		api.activityRequest({ id }).then(
			(entry) => settle(entry, false),
			() => settle(null, true),
		);
	}, [api, request, loaded, attempt]);
	const fetched =
		!loaded && linked && linked.id === request && linked.api === api
			? linked
			: undefined;
	const activity = fetched?.entry
		? withEntry(data.activity, fetched.entry)
		: data.activity;
	const requested = request
		? activity.find((entry) => entry.id === request)
		: undefined;
	// The lookup answered that the caller cannot see the request, or it no longer exists.
	const missing = !!fetched && !fetched.entry;
	const linkNote = !missing ? null : fetched?.failed ? (
		<span role="status" {...stylex.props(local.linkRetry)}>
			The linked request could not be loaded.
			<button
				type="button"
				{...stylex.props(local.textButton)}
				onClick={() => setAttempt((value) => value + 1)}
			>
				Retry
			</button>
		</span>
	) : (
		<span role="status">The linked request is no longer available.</span>
	);
	// A linked request the dashboard made is shown with every source.
	const source =
		view.source === "all" || requested?.origin === "dashboard"
			? "all"
			: "agents";
	const agentActivity = activity.filter(
		(entry) => entry.origin !== "dashboard",
	);
	const sourced = source === "all" ? activity : agentActivity;
	const hidden = activity.length - sourced.length;
	const matching = sourced.filter(
		(entry) =>
			filter.matches(entry.outcome) &&
			(!needle ||
				[entry.agent, entry.connection, entry.method, entry.target ?? ""].some(
					(value) => value.toLowerCase().includes(needle),
				)),
	);
	const pages = Math.max(1, Math.ceil(matching.length / ACTIVITY_PAGE_SIZE));
	const requestedIndex = requested
		? matching.findIndex((entry) => entry.id === requested.id)
		: -1;
	const page = Math.min(
		view.page ??
			(requestedIndex >= 0
				? Math.floor(requestedIndex / ACTIVITY_PAGE_SIZE) + 1
				: 1),
		pages,
	);
	const rows = matching.slice(
		(page - 1) * ACTIVITY_PAGE_SIZE,
		page * ACTIVITY_PAGE_SIZE,
	);
	// Every change below leaves out `request`, so changing the view lets go of a linked request.
	const sourceView = source === "all" ? ("all" as const) : undefined;
	const listView = {
		outcome: view.outcome,
		query: view.query,
		source: sourceView,
	};
	const showAll = () =>
		onViewChange({ outcome: view.outcome, query: view.query, source: "all" });
	// Bring a linked request into view once per request, when its row first renders.
	const requestedRow = useRef<HTMLTableRowElement>(null);
	const scrolledTo = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!request || scrolledTo.current === request) return;
		if (!requestedRow.current) return;
		scrolledTo.current = request;
		requestedRow.current.scrollIntoView({ block: "center" });
	});
	return (
		<div {...stylex.props(local.root)}>
			{debug ? (
				<Tabs
					label="Activity views"
					value={tab}
					items={[
						{ id: "requests", label: "Requests" },
						{ id: "debug", label: "Debug capture" },
					]}
					onChange={(next) =>
						onViewChange(next === "debug" ? { tab: "debug" } : listView)
					}
				/>
			) : null}
			{/* With no rows to frame, the linked-request note stands above the empty state. */}
			{tab === "requests" && !sourced.length && missing ? (
				<p {...stylex.props(local.notice)}>{linkNote}</p>
			) : null}
			{tab === "debug" && debug ? (
				<DebugPanel
					api={api}
					agents={data.agents}
					connections={data.connections}
					selectedPayloadId={debug.selectedPayloadId}
					onSelectPayload={debug.onSelectPayload}
				/>
			) : sourced.length ? (
				<>
					{/* The summary describes the recent requests, not an older linked one. */}
					<ActivitySummary
						activity={
							fetched?.entry
								? sourced.filter((entry) => entry.id !== fetched.entry?.id)
								: sourced
						}
					/>
					<section aria-label="Requests" {...stylex.props(local.panel)}>
						<div {...stylex.props(local.toolbar)}>
							<nav aria-label="Source" {...stylex.props(local.filters)}>
								{sources.map((item) => {
									const selected = item.id === source;
									const total =
										item.id === "all" ? activity.length : agentActivity.length;
									return (
										<button
											key={item.id}
											type="button"
											aria-current={selected ? "page" : undefined}
											{...stylex.props(
												local.segment,
												selected && local.segmentSelected,
											)}
											onClick={() =>
												onViewChange({
													outcome: view.outcome,
													query: view.query,
													source: item.id === "all" ? "all" : undefined,
												})
											}
										>
											{item.label}
											<span
												{...stylex.props(
													local.segmentCount,
													selected && local.segmentCountSelected,
												)}
											>
												{total}
											</span>
										</button>
									);
								})}
							</nav>
							<nav aria-label="Outcome" {...stylex.props(local.filters)}>
								{filters.map((item) => {
									const selected = item.id === outcome;
									const total = sourced.filter((entry) =>
										item.matches(entry.outcome),
									).length;
									return (
										<button
											key={item.id}
											type="button"
											aria-current={selected ? "page" : undefined}
											{...stylex.props(
												local.segment,
												selected && local.segmentSelected,
											)}
											onClick={() =>
												onViewChange({
													outcome: item.id === "all" ? undefined : item.id,
													query: view.query,
													source: sourceView,
												})
											}
										>
											{item.label}
											<span
												{...stylex.props(
													local.segmentCount,
													selected && local.segmentCountSelected,
												)}
											>
												{total}
											</span>
										</button>
									);
								})}
							</nav>
							<label {...stylex.props(local.search)}>
								<span {...stylex.props(layout.visuallyHidden)}>
									Search by agent, MCP connection or request
								</span>
								<MagnifyingGlassIcon
									size={16}
									aria-hidden="true"
									{...stylex.props(local.searchIcon)}
								/>
								<input
									type="search"
									value={query}
									maxLength={100}
									placeholder="Search agent, MCP or request"
									{...stylex.props(controls.input, local.searchInput)}
									onChange={(event) =>
										onViewChange(
											{
												outcome: view.outcome,
												query: event.target.value || undefined,
												source: sourceView,
											},
											true,
										)
									}
								/>
							</label>
						</div>
						{rows.length ? (
							<div {...stylex.props(local.scroll)}>
								<table {...stylex.props(styles.table, local.table)}>
									<thead {...stylex.props(styles.tableHead, local.head)}>
										<tr>
											<th
												scope="col"
												{...stylex.props(
													styles.tableHeader,
													local.cell,
													local.header,
													local.colTime,
												)}
											>
												Time
											</th>
											<th
												scope="col"
												{...stylex.props(
													styles.tableHeader,
													local.cell,
													local.header,
													local.colFit,
												)}
											>
												Agent / MCP connection
											</th>
											<th
												scope="col"
												{...stylex.props(
													styles.tableHeader,
													local.cell,
													local.header,
													local.colFit,
												)}
											>
												Request
											</th>
											<th
												scope="col"
												{...stylex.props(
													styles.tableHeader,
													local.cell,
													local.header,
													local.colOutcome,
												)}
											>
												Outcome
											</th>
											<th
												scope="col"
												{...stylex.props(
													styles.tableHeader,
													local.cell,
													local.header,
												)}
											>
												<span {...stylex.props(local.durationBox)}>
													Duration
												</span>
											</th>
										</tr>
									</thead>
									<tbody {...stylex.props(local.body)}>
										{rows.map((e, index) => {
											const group = dayLabel(e.createdAt);
											const newGroup =
												index === 0 ||
												group !== dayLabel(rows[index - 1].createdAt);
											const current = e.id === requested?.id;
											return (
												<Fragment key={e.id}>
													{newGroup ? (
														<tr {...stylex.props(local.groupLine)}>
															<th
																colSpan={5}
																scope="colgroup"
																{...stylex.props(local.groupRow)}
															>
																{group}
															</th>
														</tr>
													) : null}
													<tr
														ref={current ? requestedRow : undefined}
														aria-current={current ? "true" : undefined}
														{...stylex.props(
															stylex.defaultMarker(),
															local.row,
															current && local.rowCurrent,
														)}
													>
														<td
															{...stylex.props(
																styles.tableCell,
																local.cell,
																current && local.cellCurrent,
																styles.numeric,
																local.nowrap,
																local.cellTime,
															)}
														>
															<Timestamp value={e.createdAt} />
														</td>
														<td
															{...stylex.props(
																styles.tableCell,
																local.cell,
																current && local.cellCurrent,
																local.cellAgent,
															)}
														>
															<span
																title={`${e.agent} · ${e.connection}`}
																{...stylex.props(local.truncate)}
															>
																<span {...stylex.props(local.agent)}>
																	{e.agent}
																</span>
																<span {...stylex.props(local.detail)}>
																	{" · "}
																	{e.connection}
																</span>
															</span>
														</td>
														<td
															{...stylex.props(
																styles.tableCell,
																local.cell,
																current && local.cellCurrent,
																local.cellRequest,
															)}
														>
															<span
																title={
																	e.target
																		? `${e.method} · ${e.target}`
																		: e.method
																}
																{...stylex.props(
																	local.truncate,
																	local.truncateRequest,
																)}
															>
																<code {...stylex.props(local.code)}>
																	<span {...stylex.props(local.muted)}>
																		{e.method}
																	</span>
																	{e.target ? (
																		<>
																			<span {...stylex.props(local.muted)}>
																				{" · "}
																			</span>
																			{e.target}
																		</>
																	) : null}
																</code>
															</span>
														</td>
														<td
															{...stylex.props(
																styles.tableCell,
																local.cell,
																current && local.cellCurrent,
																local.nowrap,
																local.cellOutcome,
															)}
														>
															<OutcomeBadge outcome={e.outcome} />
														</td>
														<td
															{...stylex.props(
																styles.tableCell,
																local.cell,
																current && local.cellCurrent,
																styles.numeric,
																local.nowrap,
																local.cellDuration,
															)}
														>
															<span
																{...stylex.props(
																	local.durationBox,
																	local.duration,
																	e.durationMs >= SLOW_MS && local.durationSlow,
																)}
																title={
																	e.durationMs >= SLOW_MS
																		? "Slow request: over 10 s"
																		: undefined
																}
															>
																{formatDuration(e.durationMs)}
															</span>
														</td>
													</tr>
												</Fragment>
											);
										})}
									</tbody>
								</table>
							</div>
						) : (
							<p {...stylex.props(local.message)}>
								{needle
									? `No requests match “${query.trim()}”.`
									: "No requests with this outcome."}
							</p>
						)}
						{matching.length > ACTIVITY_PAGE_SIZE ? (
							<div {...stylex.props(local.pagination)}>
								<Pagination
									page={page}
									total={matching.length}
									size={ACTIVITY_PAGE_SIZE}
									onChange={(next) =>
										onViewChange({
											...listView,
											page: next > 1 ? next : undefined,
										})
									}
								/>
							</div>
						) : null}
						{(matching.length && matching.length <= ACTIVITY_PAGE_SIZE) ||
						hidden ||
						missing ? (
							<div {...stylex.props(local.footnote)}>
								{linkNote}
								{matching.length && matching.length <= ACTIVITY_PAGE_SIZE ? (
									<span>
										{matching.length === sourced.length
											? `Showing all ${sourced.length.toLocaleString()} recent ${sourced.length === 1 ? "request" : "requests"}`
											: `Showing ${matching.length.toLocaleString()} of ${sourced.length.toLocaleString()} recent requests`}
									</span>
								) : null}
								{hidden ? (
									<span {...stylex.props(local.hidden)}>
										{`${hidden.toLocaleString()} dashboard ${hidden === 1 ? "check" : "checks"} hidden`}
										<button
											type="button"
											{...stylex.props(local.textButton)}
											onClick={showAll}
										>
											Show all
										</button>
									</span>
								) : null}
							</div>
						) : null}
					</section>
				</>
			) : activity.length ? (
				<EmptyState
					icon={ClockCounterClockwiseIcon}
					title="No agent has made a request yet"
					action={
						<button
							{...stylex.props(controls.button)}
							type="button"
							onClick={showAll}
						>
							Show all
						</button>
					}
				>
					Requests the dashboard made, such as connection checks, are hidden.
				</EmptyState>
			) : (
				<EmptyState
					icon={ClockCounterClockwiseIcon}
					action={
						<button
							{...stylex.props(controls.button)}
							type="button"
							onClick={() => onNavigate("connections")}
						>
							Go to connections
						</button>
					}
				>
					Requests appear here once an agent or a verification reaches a server
				</EmptyState>
			)}
		</div>
	);
}

/** The loaded requests with one more, kept newest first. */
function withEntry(
	activity: Snapshot["activity"],
	entry: Snapshot["activity"][number],
) {
	const at = Date.parse(entry.createdAt);
	const index = activity.findIndex((item) => Date.parse(item.createdAt) < at);
	return index < 0
		? [...activity, entry]
		: [...activity.slice(0, index), entry, ...activity.slice(index)];
}

const mobile = "@media (max-width: 640px)";
const narrow = "@media (max-width: 760px)";
// Below 760px of card width each request stacks into two lines instead of five columns.
const stacked = "@container (max-width: 759px)";
const local = stylex.create({
	root: { display: "grid", gap: space.s4, minWidth: 0 },
	// One framed list: filters, rows and pager share the frame. The 4px inner padding insets
	// the rows' rounded hover wash and the day bands from the frame's edge.
	panel: {
		minWidth: 0,
		padding: space.s1,
		borderRadius: geometry.cornerCard,
		boxShadow: elevation.low,
		backgroundColor: colors.surface,
		// Clip, not hidden: a scroll container would stop the column headers pinning to the page.
		overflow: "clip",
		containerType: "inline-size",
	},
	toolbar: {
		display: "flex",
		alignItems: "center",
		flexWrap: "wrap",
		gap: space.s3,
		paddingInline: { default: space.s3, [mobile]: space.s2 },
		paddingBlock: space.s2,
		minHeight: 48,
	},
	// A compact segmented control: these filter the rows, so they sit below the page tabs.
	filters: {
		display: "flex",
		gap: 2,
		padding: 2,
		width: "fit-content",
		maxWidth: "100%",
		overflowX: "auto",
		borderRadius: geometry.cornerRound,
		backgroundColor: colors.insetTint,
		scrollbarWidth: "none",
	},
	segment: {
		display: "inline-flex",
		alignItems: "center",
		gap: 6,
		flexShrink: 0,
		minHeight: { default: 28, "@media (pointer: coarse)": 44 },
		paddingInline: 10,
		borderWidth: 0,
		borderRadius: geometry.cornerRound,
		backgroundColor: "transparent",
		color: {
			default: colors.muted,
			":hover": colors.text,
			":focus-visible": colors.text,
		},
		fontFamily: geometry.fontSans,
		fontSize: text.body,
		lineHeight: text.bodyLeading,
		fontWeight: 400,
		whiteSpace: "nowrap",
		cursor: "pointer",
		outline: "none",
	},
	segmentSelected: {
		fontWeight: 500,
		backgroundColor: colors.surface,
		color: {
			default: colors.text,
			":hover": colors.text,
			":focus-visible": colors.text,
		},
		boxShadow: elevation.low,
	},
	segmentCount: {
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontWeight: 400,
		fontVariantNumeric: "tabular-nums",
		opacity: 0.8,
	},
	segmentCountSelected: { opacity: 1 },
	search: {
		position: "relative",
		display: "block",
		flex: { default: "0 1 260px", [narrow]: "1 1 100%" },
		order: { default: 0, [narrow]: -1 },
		minWidth: 0,
		marginInlineStart: { default: "auto", [narrow]: 0 },
	},
	searchIcon: {
		position: "absolute",
		insetInlineStart: 12,
		top: "50%",
		transform: "translateY(-50%)",
		color: colors.muted,
		pointerEvents: "none",
	},
	searchInput: {
		paddingInlineStart: space.s8,
		boxSizing: "border-box",
		height: { default: 32, "@media (pointer: coarse)": 44 },
		minHeight: 0,
		paddingBlock: 0,
	},
	scroll: { maxWidth: "100%" },
	// Separate borders let the cells round the row's hover wash and the day bands. Narrow cards
	// stack each row (`stacked`) rather than scrolling the table sideways.
	table: {
		display: { default: "table", [stacked]: "block" },
		fontSize: text.body,
		lineHeight: text.bodyLeading,
		borderCollapse: "separate",
		borderSpacing: 0,
	},
	nowrap: { whiteSpace: "nowrap" },
	time: { fontVariantNumeric: "tabular-nums", color: colors.muted },
	// A day's heading inside the table: the shared band style, 32px, inset and rounded.
	groupRow: {
		display: { default: "table-cell", [stacked]: "flex" },
		alignItems: "center",
		height: 32,
		paddingBlock: 0,
		paddingInline: { default: space.s3, [mobile]: space.s2 },
		borderRadius: geometry.cornerInset,
		backgroundColor: colors.band,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontWeight: 500,
		textAlign: "start",
	},
	duration: { color: colors.muted, fontVariantNumeric: "tabular-nums" },
	// Slow requests (10 s or more) read in the warning colour, with no extra mark.
	durationSlow: { color: colors.warning },
	agent: { fontWeight: 500 },
	// A request opened from a link: the selected navigation fill, which keeps a clear navy
	// step on the dark surface where the 12% action tint nearly vanished. The cells carry it so
	// the row keeps its rounded ends.
	cellCurrent: {
		backgroundColor: {
			default: colors.navSelected,
			[stacked]: "transparent",
			[stylex.when.ancestor(":hover")]: {
				default: colors.navSelected,
				[stacked]: "transparent",
			},
		},
	},
	// Stacked rows hide the column headers visually; they stay in the accessibility tree.
	head: {
		position: { default: null, [stacked]: "absolute" },
		width: { default: null, [stacked]: 1 },
		height: { default: null, [stacked]: 1 },
		overflow: { default: null, [stacked]: "hidden" },
		clipPath: { default: null, [stacked]: "inset(50%)" },
		whiteSpace: { default: null, [stacked]: "nowrap" },
	},
	body: { display: { default: "table-row-group", [stacked]: "block" } },
	// Column headers pin under the page bar while the requests scroll past.
	header: {
		position: "sticky",
		// Phones keep the page bar in the flow, so the headers pin to the viewport top there.
		top: { default: "var(--page-header-height, 0px)", [narrow]: 0 },
		zIndex: 1,
		backgroundColor: colors.surface,
	},
	// Agent and Request fit their content, so Outcome and Duration follow the request and any
	// spare width collects after Duration instead of opening a gap mid-row.
	colFit: { width: "1px" },
	// Durations right-align within a fixed box at the start of the last column.
	durationBox: { display: "inline-block", minWidth: 72, textAlign: "end" },
	groupLine: { display: { default: "table-row", [stacked]: "block" } },
	// Stacked: agent, time and duration on the first line; the request and its outcome on the
	// second, so the request keeps the widest column.
	row: {
		display: { default: "table-row", [stacked]: "grid" },
		gridTemplateColumns: "minmax(0, 1fr) auto auto",
		gridTemplateAreas: '"agent time duration" "request outcome outcome"',
		columnGap: space.s3,
		rowGap: 2,
		alignItems: "center",
		padding: { default: 0, [stacked]: `${space.s2} ${space.s2}` },
		borderRadius: { default: 0, [stacked]: geometry.cornerInset },
		backgroundColor: {
			default: "transparent",
			[stacked]: { default: "transparent", ":hover": colors.hoverOverlay },
		},
	},
	rowCurrent: {
		backgroundColor: { default: "transparent", [stacked]: colors.navSelected },
	},
	cellTime: {
		gridArea: "time",
		color: { default: null, [stacked]: colors.muted },
		fontSize: { default: null, [stacked]: text.meta },
	},
	cellAgent: { gridArea: "agent" },
	cellRequest: { gridArea: "request" },
	cellOutcome: { gridArea: "outcome", justifySelf: "end" },
	cellDuration: {
		gridArea: "duration",
		justifySelf: "end",
		fontSize: { default: null, [stacked]: text.meta },
	},
	// The hidden-rows note sits at the footer's end, apart from the count.
	linkRetry: { display: "inline-flex", alignItems: "center", gap: space.s2 },
	hidden: {
		display: "inline-flex",
		alignItems: "center",
		gap: space.s2,
		marginInlineStart: "auto",
	},
	textButton: {
		minHeight: { default: 24, "@media (pointer: coarse)": 44 },
		padding: 0,
		borderWidth: 0,
		backgroundColor: "transparent",
		color: colors.action,
		fontFamily: geometry.fontSans,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontWeight: 500,
		textDecoration: {
			default: "none",
			":hover": "underline",
			":focus-visible": "underline",
		},
		textUnderlineOffset: 3,
		cursor: "pointer",
		outline: "none",
	},
	colTime: { width: 104 },
	colOutcome: { width: 168 },
	// A 40px footer row inside the card, under the last request.
	footnote: {
		display: "flex",
		alignItems: "center",
		flexWrap: "wrap",
		columnGap: space.s3,
		margin: 0,
		minHeight: 40,
		paddingInline: { default: space.s3, [mobile]: space.s2 },
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontVariantNumeric: "tabular-nums",
	},
	// Single-line rows: 40px tall, outer columns 16px from the frame (12px plus the frame's 4px
	// padding). No dividers: a rounded hover wash across the row marks it.
	cell: {
		display: { default: "table-cell", [stacked]: "block" },
		height: { default: 40, [stacked]: "auto" },
		paddingBlock: 0,
		paddingInline: { default: space.s3, [stacked]: 0 },
		minWidth: 0,
		backgroundColor: {
			default: "transparent",
			[stylex.when.ancestor(":hover")]: {
				default: colors.hoverOverlay,
				[stacked]: "transparent",
			},
		},
		borderStartStartRadius: {
			default: 0,
			":first-child": geometry.cornerInset,
		},
		borderEndStartRadius: { default: 0, ":first-child": geometry.cornerInset },
		borderStartEndRadius: { default: 0, ":last-child": geometry.cornerInset },
		borderEndEndRadius: { default: 0, ":last-child": geometry.cornerInset },
	},
	// Key figures flat on the page: no card, shadow or dividers; they wrap when narrow.
	stats: {
		display: "flex",
		flexWrap: "wrap",
		columnGap: 44,
		rowGap: space.s3,
		margin: 0,
	},
	stat: {
		display: "grid",
		gap: space.s1,
		minWidth: 0,
	},
	statLabel: {
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		whiteSpace: "nowrap",
		overflow: "hidden",
		textOverflow: "ellipsis",
	},
	statValue: {
		margin: 0,
		color: colors.text,
		fontSize: 24,
		lineHeight: "30px",
		letterSpacing: "-0.01em",
		fontWeight: 600,
		fontVariantNumeric: "tabular-nums",
	},
	// Agent and Request split what the fixed columns (about 440px with padding) leave, 40/60, so
	// long values ellipsize instead of widening the table past its card.
	truncate: {
		display: "block",
		maxWidth: {
			default: "min(360px, calc((100cqi - 440px) * 0.4))",
			[stacked]: "none",
		},
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
	},
	truncateRequest: {
		maxWidth: {
			default: "min(360px, calc((100cqi - 440px) * 0.6))",
			[stacked]: "none",
		},
	},
	muted: { color: colors.muted },
	detail: { color: colors.muted },
	code: {
		fontFamily: geometry.fontMono,
		fontSize: 13,
		lineHeight: "20px",
		color: colors.text,
	},
	message: {
		margin: 0,
		padding: `${space.s6} ${space.s4}`,
		color: colors.muted,
		fontSize: text.body,
		lineHeight: text.bodyLeading,
		textAlign: "center",
	},
	// The linked-request note above an empty state, in the footer's quiet type.
	notice: {
		margin: 0,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		textAlign: "center",
	},
	pagination: {
		paddingInline: { default: space.s3, [mobile]: space.s2 },
		paddingBottom: space.s2,
	},
});
