import {
	ArrowLeftIcon,
	CaretRightIcon,
	CheckIcon,
	UserCheckIcon,
	WarningIcon,
	XIcon,
} from "@phosphor-icons/react";
import * as stylex from "@stylexjs/stylex";
import {
	APPROVAL_PAGE_SIZE,
	type ApprovalDetail,
	type ApprovalList,
	type ApprovalListInput,
	type ApprovalStatus,
} from "@toolstile/api/approval-contract";
import type { ApprovalClient } from "@toolstile/api/client";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AgentMark } from "./AgentMark";
import { formatApprovalParameters } from "./approval-parameters";
import { ConnectionMark, ConnectionMarkPlaceholder } from "./ConnectionMark";
import { controls } from "./Control.styles";
import { formatExpiry, formatFullDate, formatRelative } from "./format";
import { layout } from "./Layout.styles";
import {
	NAVIGATION_COUNT_POLL_MS,
	refreshNavigationCount,
	useNavigationCountSync,
} from "./navigation-counts";
import { EmptyState, Pagination } from "./Primitives";
import { PlaceholderLine, ReviewPaneState } from "./ReviewPane";
import { reviewPane } from "./ReviewPane.styles";
import { useLoaded, useScopedState } from "./ScopedState";
import { SearchField } from "./SearchField";
import { StatusBadge, type StatusTone } from "./StatusBadge";
import { useToastFeedback } from "./Toast";
import {
	colors,
	geometry,
	size,
	space,
	text,
	typeScale,
} from "./tokens.stylex";

/** How often the open list loads again; an agent may be waiting, and requests last minutes. */
const LIST_POLL_MS = 10_000;
/** The list, the waiting tally and each review; a decision in one drops them all. */
const approvalScope = (scopeKey: string) => ["approvals", scopeKey] as const;
const listKeyFor = (status: ApprovalFilter, query: string, page: number) =>
	JSON.stringify([status, query, page]);

type ApprovalFilter = NonNullable<ApprovalListInput["status"]>;
/** The MCP connections the host knows, so rows can show each connection's logo. */
export type ApprovalConnection = {
	id: string;
	url: string;
	logoUrl?: string | null;
};
/** Approvals page view from validated URL search parameters; parameters never enter the URL. */
export interface ApprovalView {
	status?: ApprovalFilter;
	query?: string;
	page?: number;
	approvalId?: string;
}
type Api = Pick<
	ApprovalClient,
	"listApprovals" | "approvalDetail" | "decideApproval"
>;

const filters: { id: ApprovalFilter; label: string }[] = [
	{ id: "pending", label: "Pending" },
	{ id: "approved", label: "Approved" },
	{ id: "history", label: "History" },
	{ id: "all", label: "All" },
];
const statuses: Record<
	ApprovalStatus,
	{ label: string; tone: StatusTone; detail: string }
> = {
	pending: {
		label: "Pending",
		tone: "warning",
		detail:
			"The agent was told this call needs approval. Approving lets it retry the identical call once.",
	},
	approved: {
		label: "Approved",
		tone: "good",
		detail:
			"Approved for one retry of these exact parameters. Nothing runs until the agent retries.",
	},
	claimed: {
		label: "Running",
		tone: "action",
		detail:
			"The agent claimed this approval for a retry. It may still be waiting to send the call.",
	},
	consumed: {
		label: "Used",
		tone: "neutral",
		detail:
			"This approval was spent on a dispatch attempt and cannot be used again. Check activity for the outcome; a network failure can leave the remote result unknown.",
	},
	denied: {
		label: "Denied",
		tone: "neutral",
		detail: "Denied. The agent cannot run this call with this request.",
	},
	expired: {
		label: "Expired",
		tone: "neutral",
		detail: "Expired before it was used. The agent must ask again.",
	},
	invalidated: {
		label: "Invalidated",
		tone: "neutral",
		detail:
			"No longer valid because the agent's access or the MCP connection changed.",
	},
};
const emptyText: Record<ApprovalFilter, string> = {
	pending:
		"No calls are waiting. A call appears here when an agent uses a tool set to Require approval.",
	approved: "No approved calls are waiting for their retry.",
	history: "No decided, used or expired requests yet.",
	all: "No approval requests yet.",
};
// Common opt-out markers keep review content out of analytics or session-replay tools an embedding host may add.
const privateAttributes = {
	"data-private": "",
	"data-sensitive": "",
	"data-replay-block": "",
	"data-ph-no-capture": "",
} as const;
const privateClass = (className?: string) =>
	[className, "ph-no-capture", "rr-block"].filter(Boolean).join(" ");
/** Context the host may add: the requesting user, the selected upstream account and its origin. */
type RequestContext = {
	requesterLabel?: string | null;
	accountLabel?: string | null;
	destination?: string | null;
};
const context = (request: object) => request as RequestContext;
/** Only the origin of a destination is shown; paths and queries may carry data. */
function destinationOrigin(value?: string | null) {
	if (!value) return undefined;
	try {
		const { origin } = new URL(value);
		return origin === "null" ? undefined : origin;
	} catch {
		return undefined;
	}
}
const lowerFirst = (value: string) =>
	value.charAt(0).toLocaleLowerCase() + value.slice(1);
const expired = (request: { status: ApprovalStatus; expiresAt: string }) =>
	request.status === "pending" && Date.parse(request.expiresAt) <= Date.now();

/**
 * Per-call approval inbox. The filter, search, page and selected request live in the URL;
 * the selected request opens as an inline review beside the list, never as a dialog.
 * `scopeKey` identifies the current authenticated view so stale results never cross it.
 */
export function ApprovalPanel({
	api,
	view,
	onViewChange,
	renderLink,
	scopeKey,
	connections = [],
}: {
	api: Api;
	view: ApprovalView;
	connections?: ApprovalConnection[];
	/** `replace` is set while typing a search so each keystroke does not add history. */
	onViewChange(view: ApprovalView, replace?: boolean): void;
	/** Router link to this page with another view. */
	renderLink(link: {
		view: ApprovalView;
		className: string;
		children: ReactNode;
		"aria-current"?: "page";
		"aria-label"?: string;
	}): ReactNode;
	scopeKey: string;
}) {
	const status = view.status ?? "pending";
	const page = view.page ?? 1;
	const query = view.query ?? "";
	const listView: ApprovalView = {
		status: view.status,
		query: view.query,
		page: view.page,
	};
	// A poll or a decision reloads the same list in place; a new filter, search or page loads
	// new rows.
	const { current, refresh } = useLoaded<ApprovalList>({
		scope: approvalScope(scopeKey),
		key: listKeyFor(status, query.trim(), page),
		poll: LIST_POLL_MS,
		load: () => {
			const trimmed = query.trim();
			return api.listApprovals({
				status,
				...(trimmed ? { query: trimmed } : {}),
				...(page > 1 ? { page: Math.min(page, 1000) } : {}),
			});
		},
		failure: (error) =>
			error instanceof Error
				? error.message
				: "Approval requests could not be loaded.",
	});
	const requests = current?.data?.requests ?? [];
	// An empty list sits flat on the page under its filters, like other empty states.
	const empty = !!current && !current.error && !requests.length;
	const selected = view.approvalId;
	const showingDefaultPending =
		status === "pending" && !query.trim() && page === 1;
	// The waiting tally on the Pending tab, whichever filter is open. Unfiltered pending page 1
	// is the same cached list, which then polls once for both.
	const pendingCount = useLoaded<ApprovalList>({
		scope: approvalScope(scopeKey),
		key: listKeyFor("pending", "", 1),
		poll: showingDefaultPending ? undefined : NAVIGATION_COUNT_POLL_MS,
		load: () => api.listApprovals({ status: "pending" }),
		failure: "",
	}).current?.data?.total;
	useNavigationCountSync("approvals", pendingCount);
	const tabs: { id: ApprovalFilter; label: string; count?: number }[] =
		filters.map((filter) =>
			filter.id === "pending" ? { ...filter, count: pendingCount } : filter,
		);
	const marks = new Map(connections.map((c) => [c.id, c]));
	return (
		<div
			{...stylex.props(
				reviewPane.layout,
				!!selected && reviewPane.layoutReviewing,
			)}
		>
			<div
				{...stylex.props(
					styles.listColumn,
					!!selected && styles.listWhileReviewing,
				)}
			>
				<section
					aria-label="Approval requests"
					{...stylex.props(
						empty ? reviewPane.panelFlat : reviewPane.panel,
						styles.panelContainer,
					)}
				>
					<div {...stylex.props(styles.toolbar, empty && styles.toolbarFlat)}>
						{/* A segmented filter: every status is a slice of the same request list. */}
						<nav
							aria-label="Approval status"
							{...stylex.props(reviewPane.filters)}
						>
							{tabs.map((item) => {
								const isCurrent = item.id === status;
								return (
									<button
										key={item.id}
										type="button"
										aria-current={isCurrent ? "page" : undefined}
										{...stylex.props(
											reviewPane.segment,
											isCurrent && reviewPane.segmentSelected,
										)}
										onClick={() =>
											onViewChange({
												status: item.id === "pending" ? undefined : item.id,
												query: view.query,
											})
										}
									>
										{item.label}
										{item.count ? (
											<span
												{...stylex.props(
													reviewPane.segmentCount,
													isCurrent && reviewPane.segmentCountSelected,
												)}
											>
												{item.count.toLocaleString()}
											</span>
										) : null}
									</button>
								);
							})}
						</nav>
						<SearchField
							label="Search by tool, agent or MCP connection"
							iconSize={16}
							containerStyle={styles.search}
							value={query}
							maxLength={100}
							placeholder="Search tool, agent or MCP"
							inputStyle={styles.searchInput}
							onChange={(event) =>
								onViewChange(
									{
										status: view.status,
										query: event.target.value || undefined,
										approvalId: view.approvalId,
									},
									true,
								)
							}
						/>
					</div>
					{current?.error || !current ? (
						<ReviewPaneState
							error={current?.error}
							loadingLabel="Loading approval requests…"
							onRetry={() => void refresh()}
							placeholder={
								<ul {...stylex.props(reviewPane.list)}>
									{placeholderRows.map((shape) => (
										<li key={shape.tool} {...stylex.props(reviewPane.item)}>
											<span {...stylex.props(reviewPane.row)}>
												<ApprovalRowContent
													shape={shape}
													filter={status}
													reviewing={!!selected}
												/>
											</span>
										</li>
									))}
								</ul>
							}
						/>
					) : requests.length ? (
						<ul {...stylex.props(reviewPane.list)}>
							{requests.map((request) => {
								const isSelected = request.id === selected;
								return (
									<li key={request.id} {...stylex.props(reviewPane.item)}>
										{renderLink({
											view: { ...listView, approvalId: request.id },
											"aria-current": isSelected ? "page" : undefined,
											className:
												stylex.props(
													reviewPane.row,
													isSelected && reviewPane.rowSelected,
												).className ?? "",
											children: (
												<ApprovalRowContent
													request={request}
													connection={marks.get(request.connectionId)}
													filter={status}
													reviewing={!!selected}
													selected={isSelected}
												/>
											),
										})}
									</li>
								);
							})}
						</ul>
					) : (
						<EmptyState icon={UserCheckIcon}>
							{query.trim()
								? `No requests match “${query.trim()}”.`
								: emptyText[status]}
						</EmptyState>
					)}
					{current?.data ? (
						<div {...stylex.props(styles.pagination)}>
							<Pagination
								page={page}
								total={current.data.total}
								size={APPROVAL_PAGE_SIZE}
								onChange={(next) =>
									onViewChange({
										...listView,
										page: next > 1 ? next : undefined,
									})
								}
							/>
						</div>
					) : null}
				</section>
			</div>
			{selected ? (
				<ApprovalReview
					key={`${scopeKey}:${selected}`}
					api={api}
					id={selected}
					scopeKey={scopeKey}
					back={renderLink({
						view: listView,
						className:
							stylex.props(
								controls.button,
								controls.small,
								controls.quiet,
								reviewPane.back,
							).className ?? "",
						"aria-label": "Close review and show all requests",
						children: (
							<>
								<ArrowLeftIcon aria-hidden="true" />
								<span {...stylex.props(reviewPane.backLabel)}>Requests</span>
							</>
						),
					})}
				/>
			) : null}
		</div>
	);
}

type ApprovalRow = ApprovalList["requests"][number];
const markSize = 32;
const agentMarkSize = 16;
/** Line widths, in ems, for the loading rows. */
const placeholderRows = [
	{ tool: 9, meta: 16, when: 7 },
	{ tool: 12, meta: 12, when: 6 },
	{ tool: 7, meta: 18, when: 7 },
];

/**
 * One approval row's parts. Without a request it draws the same parts as quiet fills for a
 * loading row, so a change to the row changes its placeholder too.
 */
function ApprovalRowContent({
	request,
	connection,
	filter,
	reviewing,
	selected = false,
	shape = placeholderRows[0],
}: {
	request?: ApprovalRow;
	connection?: ApprovalConnection;
	filter: ApprovalFilter;
	reviewing: boolean;
	selected?: boolean;
	shape?: (typeof placeholderRows)[number];
}) {
	const state = request
		? expired(request)
			? statuses.expired
			: statuses[request.status]
		: undefined;
	// Inside the Pending tab every row is pending; the age says enough.
	// Loading rows draw a badge slot wherever the tab's rows show a status.
	const showState =
		filter !== "pending" || (!!state && state !== statuses.pending);
	const waiting = request
		? request.status === "pending" && !expired(request)
		: filter === "pending" || filter === "all";
	return (
		<>
			{request ? (
				<ConnectionMark
					label={request.connectionLabel}
					url={connection?.url ?? ""}
					logoUrl={connection?.logoUrl}
					size={markSize}
				/>
			) : (
				<ConnectionMarkPlaceholder
					size={markSize}
					xstyle={reviewPane.placeholder}
				/>
			)}
			<span {...stylex.props(styles.rowMain)}>
				<code {...stylex.props(styles.rowTool)}>
					{request ? request.tool : <PlaceholderLine width={shape.tool} />}
				</code>
				<span {...stylex.props(styles.rowMeta)}>
					{request ? (
						<AgentMark label={request.agentLabel} size={agentMarkSize} />
					) : (
						<ConnectionMarkPlaceholder
							size={agentMarkSize}
							xstyle={reviewPane.placeholder}
						/>
					)}
					<span {...stylex.props(styles.rowMetaText)}>
						{request ? (
							[
								request.agentLabel,
								request.connectionLabel,
								context(request).accountLabel,
							]
								.filter(Boolean)
								.join(" · ")
						) : (
							<PlaceholderLine width={shape.meta} />
						)}
					</span>
				</span>
			</span>
			{!showState ? null : state ? (
				<StatusBadge status={state.label} tone={state.tone} />
			) : (
				<StatusBadge status="" tone="neutral">
					<PlaceholderLine width={4} />
				</StatusBadge>
			)}
			{/* One quiet time column: when it was asked, and for pending requests when it
			    lapses. Under two hours left is worth noticing, so it becomes a status. */}
			<span {...stylex.props(styles.rowWhen)}>
				{request ? (
					<RequestWhen request={request} />
				) : (
					<PlaceholderLine width={shape.when} />
				)}
			</span>
			<span
				aria-hidden="true"
				{...stylex.props(
					controls.button,
					controls.small,
					styles.rowReview,
					reviewing && styles.rowReviewCompact,
					selected && styles.rowReviewSelected,
					!request && reviewPane.placeholder,
				)}
			>
				{reviewing ? null : (
					<span {...stylex.props(styles.rowReviewLabel)}>
						{waiting ? "Review" : "View"}
					</span>
				)}
				<CaretRightIcon size={14} />
			</span>
		</>
	);
}

function RequestWhen({ request }: { request: ApprovalRow }) {
	return (
		<>
			<span title={formatFullDate(request.createdAt)}>
				{formatRelative(request.createdAt, Date.now(), { compact: true })}
			</span>
			{request.status === "pending" && !expired(request) ? (
				<>
					<span aria-hidden="true">·</span>
					<span title={formatFullDate(request.expiresAt)}>
						{Date.parse(request.expiresAt) - Date.now() < 7_200_000 ? (
							<StatusBadge
								status={lowerFirst(formatExpiry(request.expiresAt))}
								tone="warning"
							/>
						) : (
							lowerFirst(formatExpiry(request.expiresAt))
						)}
					</span>
				</>
			) : null}
		</>
	);
}

/** Inline review of one request: identities, expiry and the exact parameters. */
function ApprovalReview({
	api,
	id,
	scopeKey,
	back,
}: {
	api: Api;
	id: string;
	scopeKey: string;
	back: ReactNode;
}) {
	const scope = `${scopeKey}:${id}`;
	const notify = useToastFeedback(scope);
	const queryClient = useQueryClient();
	const [deciding, setDeciding] = useScopedState<"approve" | "deny" | null>(
		scope,
		null,
	);
	const [failure, setFailure] = useScopedState(scope, "");
	const headingRef = useRef<HTMLHeadingElement>(null);
	// A synchronous guard so a double click cannot send a second decision.
	const submitting = useRef(false);
	const {
		current: detail,
		refreshing,
		refresh,
	} = useLoaded<ApprovalDetail>({
		scope: approvalScope(scopeKey),
		key: `request:${id}`,
		load: () => api.approvalDetail({ id }),
		failure: (error) =>
			error instanceof Error
				? error.message
				: "This request could not be loaded.",
	});
	// Expiry is rechecked each minute so the buttons do not outlive the request.
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((value) => value + 1), 30_000);
		return () => clearInterval(timer);
	}, []);
	const request = detail?.data;
	async function decide(decision: "approve" | "deny") {
		if (submitting.current || !request) return;
		submitting.current = true;
		setDeciding(decision);
		setFailure("");
		try {
			const result = await api.decideApproval({ id, decision });
			if (!result.ok) {
				setFailure(
					"This request can no longer be decided. Its current state is shown below.",
				);
			} else
				notify(
					decision === "approve"
						? `Approved ${request.tool} once. The agent can retry the identical call.`
						: `Denied ${request.tool}.`,
				);
		} catch (error) {
			setFailure(
				error instanceof Error ? error.message : "The decision was not saved.",
			);
		} finally {
			submitting.current = false;
			// Also when the review was closed meanwhile: the list and the sidebar must not keep it.
			void refresh();
			refreshNavigationCount(queryClient, "approvals");
			setDeciding(null);
			headingRef.current?.focus({ preventScroll: true });
		}
	}
	const state = request
		? expired(request)
			? statuses.expired
			: statuses[request.status]
		: null;
	const parameterDisplay = request?.parameters
		? formatApprovalParameters(request.parameters)
		: { text: "", hasHiddenCharacters: false };
	const decidable =
		!!request &&
		!refreshing &&
		request.status === "pending" &&
		request.canDecide &&
		!expired(request);
	return (
		<section
			aria-labelledby={`approval-${id}-title`}
			{...privateAttributes}
			className={privateClass(
				stylex.props(reviewPane.panel, reviewPane.review).className,
			)}
		>
			<header {...stylex.props(reviewPane.reviewHeader)}>
				{back}
				<h2
					ref={headingRef}
					tabIndex={-1}
					id={`approval-${id}-title`}
					{...stylex.props(reviewPane.reviewTitle)}
				>
					{request ? (
						<code {...stylex.props(styles.reviewTool)}>{request.tool}</code>
					) : (
						"Approval request"
					)}
				</h2>
				{state ? <StatusBadge status={state.label} tone={state.tone} /> : null}
			</header>
			{!request ? (
				<ReviewPaneState
					variant="detail"
					error={
						detail?.error
							? `This request is unavailable or you no longer have access. ${detail.error}`
							: undefined
					}
					loadingLabel="Loading request…"
					onRetry={() => void refresh()}
				/>
			) : (
				<div {...stylex.props(reviewPane.reviewBody)}>
					<p {...stylex.props(layout.muted)}>{state?.detail}</p>
					<dl {...stylex.props(styles.facts)}>
						{context(request).requesterLabel ? (
							<Fact label="Requested by">
								{context(request).requesterLabel}
							</Fact>
						) : null}
						<Fact label="Agent">{request.agentLabel}</Fact>
						<Fact label="MCP connection">{request.connectionLabel}</Fact>
						{context(request).accountLabel ? (
							<Fact label="Account used">{context(request).accountLabel}</Fact>
						) : null}
						{destinationOrigin(context(request).destination) ? (
							<Fact label="Destination">
								{destinationOrigin(context(request).destination)}
							</Fact>
						) : null}
						<Fact label="Requested">
							<Time value={request.createdAt} />
						</Fact>
						{request.status === "pending" || request.status === "approved" ? (
							<Fact label="Expires">
								<Time value={request.expiresAt} />
							</Fact>
						) : null}
						{request.decidedAt ? (
							<Fact label="Decided">
								<Time value={request.decidedAt} />
								{request.decidedBy ? ` by ${request.decidedBy}` : ""}
							</Fact>
						) : null}
					</dl>
					<div {...stylex.props(styles.parameters)}>
						<h3 {...stylex.props(reviewPane.subheading)}>Parameters</h3>
						{parameterDisplay.hasHiddenCharacters ? (
							<p
								id={`approval-${id}-unicode-warning`}
								role="note"
								{...stylex.props(styles.unicodeWarning)}
							>
								<WarningIcon
									size={16}
									aria-hidden="true"
									{...stylex.props(styles.unicodeWarningIcon)}
								/>
								<span>
									Some parameters contain hidden or direction-changing
									characters. They are shown as Unicode escapes below. Check
									these values before approving.
								</span>
							</p>
						) : null}
						{request.parameters ? (
							// A read-only text area escapes the JSON, scrolls and is keyboard focusable.
							<textarea
								readOnly
								spellCheck={false}
								aria-label={`Exact parameters for ${request.tool}`}
								aria-describedby={
									parameterDisplay.hasHiddenCharacters
										? `approval-${id}-unicode-warning`
										: undefined
								}
								rows={Math.min(
									16,
									Math.max(3, parameterDisplay.text.split("\n").length),
								)}
								value={parameterDisplay.text}
								{...privateAttributes}
								className={privateClass(
									stylex.props(
										controls.textarea,
										reviewPane.code,
										styles.codeResize,
									).className,
								)}
							/>
						) : (
							<p {...stylex.props(layout.muted)}>
								{request.status === "pending" && !request.canDecide
									? "Only people who can decide this request see its parameters."
									: "The parameters for this request are no longer retained."}
							</p>
						)}
					</div>
					{failure ? (
						<p role="alert" {...stylex.props(reviewPane.errorText)}>
							{failure}
						</p>
					) : null}
					{request.status === "pending" && !expired(request) ? (
						request.canDecide ? (
							<div {...stylex.props(styles.decision)}>
								<p {...stylex.props(layout.meta, styles.decisionNote)}>
									Approval covers one retry of exactly these parameters by this
									agent. It does not run the call.
								</p>
								<div {...stylex.props(layout.actions)}>
									<button
										type="button"
										disabled={!decidable || !!deciding}
										{...stylex.props(controls.button, controls.quiet)}
										onClick={() => void decide("deny")}
									>
										<XIcon aria-hidden="true" />
										{deciding === "deny" ? "Denying…" : "Deny"}
									</button>
									<button
										type="button"
										disabled={!decidable || !!deciding}
										{...stylex.props(controls.button, controls.primary)}
										onClick={() => void decide("approve")}
									>
										<CheckIcon aria-hidden="true" />
										{deciding === "approve" ? "Approving…" : "Approve once"}
									</button>
								</div>
							</div>
						) : (
							<p {...stylex.props(layout.meta, styles.decision)}>
								<UserCheckIcon
									size={16}
									aria-hidden="true"
									{...stylex.props(styles.inlineIcon)}
								/>
								You can view this request, but only an authorized reviewer can
								decide it.
							</p>
						)
					) : null}
				</div>
			)}
		</section>
	);
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div {...stylex.props(styles.fact)}>
			<dt {...stylex.props(styles.factLabel)}>{label}</dt>
			<dd {...stylex.props(styles.factValue)}>{children}</dd>
		</div>
	);
}

function Time({ value }: { value: string }) {
	return (
		<time dateTime={value} title={formatFullDate(value)}>
			{formatRelative(value)}
		</time>
	);
}

const mobile = "@media (max-width: 760px)";
// The list panel narrows beside the review, so its filter row follows the panel's width.
const narrowList = "@container (max-width: 599px)";

const styles = stylex.create({
	listColumn: { display: "grid", gap: space.s2, minWidth: 0 },
	listWhileReviewing: { display: { default: "grid", [mobile]: "none" } },
	panelContainer: { containerType: "inline-size" },
	// Flat, the filters line up with the page header instead of the card's inset.
	toolbarFlat: { paddingInline: 0 },
	toolbar: {
		display: "flex",
		alignItems: "center",
		flexWrap: "wrap",
		justifyContent: "space-between",
		gap: space.s3,
		minHeight: 48,
		paddingBlock: space.s2,
		paddingInline: { default: space.s3, [mobile]: space.s2 },
	},
	search: {
		display: "block",
		flex: { default: "0 1 260px", [narrowList]: "1 1 100%" },
		order: { default: 0, [narrowList]: -1 },
		minWidth: 0,
		alignSelf: "center",
		marginBlock: 0,
	},
	searchInput: {
		paddingInlineStart: space.s8,
		boxSizing: "border-box",
		height: size.control,
		minHeight: size.control,
		paddingBlock: 0,
	},
	rowMain: { display: "grid", gap: space.s0_5, flex: 1, minWidth: 0 },
	rowTool: {
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
		// Mono at 13px reads as heavy as the 14px sans titles elsewhere, not heavier.
		fontFamily: geometry.fontMono,
		fontSize: 13,
		lineHeight: "20px",
	},
	rowMeta: {
		display: "flex",
		alignItems: "center",
		gap: 6,
		minWidth: 0,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
	},
	rowMetaText: {
		minWidth: 0,
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
	},
	// A secondary "Review ›" button; the whole row is the link, so it is drawn, not focusable.
	rowReview: {
		gap: space.s1,
		flexShrink: 0,
		height: 28,
		minHeight: 28,
		paddingInlineStart: space.s3,
		paddingInlineEnd: space.s2,
		fontWeight: 500,
		pointerEvents: "none",
	},
	rowReviewCompact: {
		paddingInline: 0,
		width: size.controlSm,
		justifyContent: "center",
	},
	rowReviewSelected: {
		outline: `2px solid ${colors.focusRing}`,
		outlineOffset: 1,
	},
	rowReviewLabel: { display: { default: "inline", [mobile]: "none" } },
	// "3m ago · expires tomorrow": one muted, fixed-width meta column.
	rowWhen: {
		display: { default: "inline-flex", [mobile]: "none" },
		alignItems: "center",
		justifyContent: "flex-end",
		gap: 6,
		flexShrink: 0,
		minWidth: 200,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontVariantNumeric: "tabular-nums",
		whiteSpace: "nowrap",
	},
	pagination: {
		paddingInline: { default: space.s4, [mobile]: space.s3 },
		paddingBottom: space.s2,
	},
	reviewTool: { fontFamily: geometry.fontMono },
	facts: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 180px), 1fr))",
		gap: `${space.s2} ${space.s4}`,
		margin: 0,
	},
	fact: { display: "grid", gap: space.s0_5, minWidth: 0 },
	factLabel: {
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
	},
	factValue: {
		margin: 0,
		fontSize: text.body,
		lineHeight: text.bodyLeading,
		overflowWrap: "anywhere",
	},
	parameters: { display: "grid", gap: space.s2, minWidth: 0 },
	// The flat warning strip of `Notice tone="warning"`; a paragraph so it keeps its id.
	unicodeWarning: {
		display: "flex",
		alignItems: "flex-start",
		gap: space.s2,
		margin: 0,
		padding: `${space.s2} ${space.s3}`,
		borderRadius: geometry.cornerInset,
		backgroundColor: colors.warningTint,
		color: colors.text,
		fontSize: text.body,
		lineHeight: typeScale.leading13,
	},
	unicodeWarningIcon: {
		flexShrink: 0,
		width: size.icon,
		height: size.icon,
		marginTop: 1,
		color: colors.warning,
	},
	codeResize: { resize: "vertical" },
	// Separated by the body's 12px gap; no rule above the actions.
	decision: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		flexWrap: "wrap",
		gap: space.s3,
		margin: 0,
	},
	decisionNote: { flex: "1 1 220px" },
	inlineIcon: { flexShrink: 0, verticalAlign: "-3px", marginInlineEnd: 6 },
});
