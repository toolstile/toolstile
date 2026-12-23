import { Popover } from "@base-ui/react/popover";
import {
	CaretDownIcon,
	CaretRightIcon,
	DesktopTowerIcon,
	HardDrivesIcon,
	type Icon,
	LaptopIcon,
	PencilSimpleIcon,
	PlusIcon,
	TerminalWindowIcon,
	TrashIcon,
} from "@phosphor-icons/react";
import * as stylex from "@stylexjs/stylex";
import type { Snapshot } from "@toolstile/api/contract";
import { type ReactNode, type SyntheticEvent, useState } from "react";
import { AgentMark } from "./AgentMark";
import {
	type AccessSource,
	agentAccessSummaries,
	agentRuleSets,
	sourceNames,
} from "./access-rules";
import { ConnectionMark } from "./ConnectionMark";
import { darkMonochrome } from "./ConnectorLogo";
import { controls } from "./Control.styles";
import { type AccessLinkRenderer, useDashboard } from "./DashboardContext";
import { formatExpiry, formatFullDate } from "./format";
import { InlineRename } from "./InlineRename";
import { layout } from "./Layout.styles";
import { popupClassName, popupStyles } from "./Popup.styles";
import { EmptyState } from "./Primitives";
import { StatusBadge } from "./StatusBadge";
import { IconAction as BaseIconAction } from "./Tooltip";
import {
	colors,
	elevation,
	geometry,
	size,
	space,
	text,
} from "./tokens.stylex";

/** A laptop, server or desktop glyph guessed from the device name; only decoration. */
export function deviceIcon(label: string): Icon {
	if (/mac\s?book|laptop|notebook|thinkpad|xps/i.test(label)) return LaptopIcon;
	if (/runner|server|\bci\b|build|node|vm|host|prod|staging/i.test(label))
		return HardDrivesIcon;
	return DesktopTowerIcon;
}

const week = 7 * 24 * 60 * 60 * 1000;
const reducedMotion = "@media (prefers-reduced-motion: reduce)";

/**
 * The devices page: each device is a heading over a grid of equal-height agent cards. A card
 * shows the agent's name and its MCP connections as an avatar group; the group opens the
 * connection list with each one's access summary. Every action is one click.
 */
export function DevicesPage() {
	const {
		data,
		api,
		busy,
		renaming,
		setRenaming,
		rename,
		finishRename,
		createToken,
		confirm,
		openConnectAgent,
		onAccessViewChange,
		renderAccessLink,
		catalogs,
		accessSources,
	} = useDashboard();
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
	const toggle = (id: string) =>
		setCollapsed((current) => {
			const next = new Set(current);
			if (!next.delete(id)) next.add(id);
			return next;
		});
	return (
		<>
			{data.devices.length ? (
				<div {...stylex.props(local.devices)}>
					{data.devices.map((d) => {
						const agents = data.agents.filter((a) => a.deviceId === d.id);
						const open = !collapsed.has(d.id);
						const gridId = `device-agents-${d.id}`;
						const DeviceIcon = deviceIcon(d.label);
						return (
							<section key={d.id} aria-label={d.label}>
								<div
									data-rename-anchor={d.id}
									{...stylex.props(stylex.defaultMarker(), local.deviceHeader)}
								>
									<DeviceIcon
										size={16}
										aria-hidden="true"
										{...stylex.props(local.deviceIcon)}
									/>
									<h2 {...stylex.props(local.deviceTitle)}>
										{renaming?.kind === "device" && renaming.id === d.id ? (
											<InlineRename
												label={d.label}
												fieldLabel="Device name"
												busy={busy}
												onSave={(label) => rename("device", d.id, label)}
												onCancel={() => finishRename(d.id)}
											/>
										) : (
											<RenameTrigger
												label={d.label}
												disabled={busy}
												onClick={() =>
													setRenaming({ kind: "device", id: d.id })
												}
											/>
										)}
									</h2>
									<button
										type="button"
										aria-expanded={open}
										aria-controls={gridId}
										aria-label={`${open ? "Hide" : "Show"} agents on ${d.label}`}
										title={open ? "Hide agents" : "Show agents"}
										onClick={() => toggle(d.id)}
										{...stylex.props(
											controls.button,
											controls.quiet,
											controls.small,
											controls.iconOnly,
											local.mutedIcon,
										)}
									>
										<CaretDownIcon
											size={14}
											aria-hidden="true"
											{...stylex.props(local.caret, !open && local.caretClosed)}
										/>
									</button>
									<span {...stylex.props(local.deviceActions)}>
										<IconAction
											label="Create an agent token"
											icon={TerminalWindowIcon}
											disabled={busy}
											onClick={() => createToken(d.id)}
										/>
										<IconAction
											label="Remove device"
											icon={TrashIcon}
											danger
											disabled={busy}
											onClick={() => {
												const count = agents.length;
												confirm({
													title: `Remove ${d.label}?`,
													body: count
														? `Removes this device and its ${count} ${count === 1 ? "agent" : "agents"}. Their access stops immediately.`
														: "Removes this device.",
													confirmLabel: "Remove device",
													success: "Device removed",
													work: () => api.revokeDevice({ id: d.id }),
												});
											}}
										/>
									</span>
								</div>
								<div
									id={gridId}
									hidden={!open}
									{...stylex.props(local.agentGrid)}
								>
									{agents.map((a) => {
										const remove = () =>
											confirm({
												title: `Remove ${a.label}?`,
												body: "Stops this agent's access immediately.",
												confirmLabel: "Remove agent",
												success: "Agent removed",
												work: () => api.revokeAgent({ id: a.id }),
											});
										return (
											<article
												key={a.id}
												aria-label={`${a.label} on ${d.label}`}
												data-rename-anchor={a.id}
												{...stylex.props(
													stylex.defaultMarker(),
													local.agentCard,
												)}
											>
												<AgentMark label={a.label} size={28} />
												<div {...stylex.props(local.agentText)}>
													<h3 {...stylex.props(local.agentTitle)}>
														{renaming?.kind === "agent" &&
														renaming.id === a.id ? (
															<InlineRename
																label={a.label}
																fieldLabel="Agent name"
																busy={busy}
																onSave={(label) => rename("agent", a.id, label)}
																onCancel={() => finishRename(a.id)}
															/>
														) : (
															<RenameTrigger
																label={a.label}
																truncate
																disabled={busy}
																onClick={() =>
																	setRenaming({ kind: "agent", id: a.id })
																}
															/>
														)}
													</h3>
													<AgentState
														revoked={a.revoked}
														expiresAt={a.expiresAt}
													/>
												</div>
												<AgentAccess
													data={data}
													catalogs={catalogs}
													sources={accessSources}
													agentId={a.id}
													agentLabel={`${a.label} on ${d.label}`}
													renderLink={renderAccessLink}
													busy={busy}
													onGrant={() =>
														onAccessViewChange(
															{ server: undefined },
															false,
															a.id,
														)
													}
													onRemove={remove}
												/>
											</article>
										);
									})}
									{!agents.length && (
										<p {...stylex.props(local.empty)}>
											No agents connected yet
										</p>
									)}
								</div>
							</section>
						);
					})}
				</div>
			) : (
				<EmptyState
					icon={DesktopTowerIcon}
					action={
						<button
							type="button"
							{...stylex.props(controls.button)}
							onClick={() => openConnectAgent()}
						>
							<PlusIcon />
							Connect an agent
						</button>
					}
				>
					Connect an agent and its device appears here
				</EmptyState>
			)}
		</>
	);
}

/** A device or agent name that starts renaming in place when clicked. */
function RenameTrigger({
	label,
	disabled,
	onClick,
	truncate = false,
}: {
	label: string;
	disabled: boolean;
	onClick(): void;
	/**
	 * One line with an ellipsis for names inside a fixed-width card; the title keeps the rest.
	 * The pencil would take the name's room, so a hover wash shows the name can be edited.
	 */
	truncate?: boolean;
}) {
	return (
		<button
			type="button"
			title={truncate ? `Rename ${label}` : "Rename"}
			disabled={disabled}
			onClick={onClick}
			data-rename-trigger=""
			{...stylex.props(local.renameTrigger, truncate && local.renameInCard)}
		>
			<span {...stylex.props(truncate && layout.truncate)}>{label}</span>
			{truncate ? null : (
				<PencilSimpleIcon
					size={12}
					aria-hidden="true"
					{...stylex.props(local.renameIcon)}
				/>
			)}
		</button>
	);
}

/** A small icon-only action labelled by a tooltip, shown while its row or card is pointed at. */
function IconAction({
	danger = false,
	...props
}: {
	label: string;
	icon: Icon;
	danger?: boolean;
	disabled: boolean;
	onClick(): void;
}) {
	return (
		<BaseIconAction
			{...props}
			danger={danger}
			xstyle={[danger ? local.dangerOnHover : local.mutedIcon, local.revealed]}
		/>
	);
}

/**
 * The agent's authorization state under its name: revoked, expired or expiring as a status,
 * with the full date in the title. Agents without an expiry show nothing.
 */
function AgentState({
	revoked,
	expiresAt,
}: {
	revoked: boolean;
	expiresAt: string | null;
}) {
	let badge: ReactNode = null;
	if (revoked) badge = <StatusBadge status="Revoked" tone="bad" />;
	else if (expiresAt) {
		const left = new Date(expiresAt).getTime() - Date.now();
		badge = (
			<StatusBadge
				status={formatExpiry(expiresAt)}
				tone={left <= 0 ? "bad" : left <= week ? "warning" : "neutral"}
			/>
		);
	}
	if (!badge) return null;
	return (
		<span
			title={expiresAt && !revoked ? formatFullDate(expiresAt) : undefined}
			{...stylex.props(local.term)}
		>
			{badge}
		</span>
	);
}

/** A connection logo cropped to a circle for the avatar group, or the letter mark. */
function ConnectionAvatar({
	label,
	url,
	logoUrl,
	size,
}: {
	label: string;
	url: string;
	logoUrl?: string | null;
	size: number;
}) {
	const [mono, setMono] = useState(false);
	if (!logoUrl?.startsWith("/connector-logos/"))
		return <ConnectionMark label={label} url={url} size={size} />;
	return (
		<img
			src={logoUrl}
			alt=""
			width={size}
			height={size}
			decoding="async"
			onLoad={(event: SyntheticEvent<HTMLImageElement>) =>
				setMono(darkMonochrome(event.currentTarget))
			}
			{...stylex.props(local.logoImage, mono && layout.monochromeInvert)}
		/>
	);
}

/**
 * How many of a connection's tools a limited grant allows, as "13/31 tools" when the catalog is
 * known in this browser, else "13 tools". Undefined under full access, which named tools do not
 * limit, and when the grant names no tools.
 */
function allowedTools(
	data: Snapshot,
	agentId: string,
	connectionId: string,
	total: number | undefined,
	sources?: readonly AccessSource[],
) {
	const sets = agentRuleSets(data, agentId, connectionId, sources);
	if (sets.some((r) => r.full)) return undefined;
	const blocked = new Set(sets.flatMap((r) => r.block.tools));
	const allowed = new Set(
		sets
			.flatMap((r) => [...r.allow.tools, ...(r.requireApproval ?? [])])
			.filter((tool) => !blocked.has(tool)),
	);
	if (!allowed.size) return undefined;
	const count = total ? `${allowed.size}/${total}` : allowed.size;
	return `${count} ${(total || allowed.size) === 1 ? "tool" : "tools"}`;
}

/** Circles in an avatar group: four connections, or three and "+N" for the rest. */
const avatarSlots = 4;

/**
 * An agent's access as an avatar group of its MCP connections, so every card keeps one height.
 * Hover, focus or a tap opens the list: each connection links to its access page with the
 * exact summary and any tool limit, followed by the agent's own actions.
 */
function AgentAccess({
	data,
	catalogs,
	sources,
	agentId,
	agentLabel,
	renderLink,
	busy,
	onGrant,
	onRemove,
}: {
	data: Snapshot;
	catalogs: ReturnType<typeof useDashboard>["catalogs"];
	/** Read-only access the host adds; each connection it applies to names it. */
	sources?: readonly AccessSource[];
	agentId: string;
	/** "Codex on Akshits-Mac-mini", naming the agent in the trigger and its actions. */
	agentLabel: string;
	renderLink: AccessLinkRenderer;
	busy: boolean;
	onGrant(): void;
	onRemove(): void;
}) {
	const summaries = agentAccessSummaries(data, agentId, sources);
	if (!summaries.length) {
		return (
			<span {...stylex.props(local.access)}>
				<button type="button" onClick={onGrant} {...stylex.props(local.grant)}>
					Grant access
					<span {...stylex.props(layout.visuallyHidden)}>
						{` to ${agentLabel}`}
					</span>
				</button>
				<span {...stylex.props(local.hoverOnly)}>
					<IconAction
						label="Remove agent"
						icon={TrashIcon}
						danger
						disabled={busy}
						onClick={onRemove}
					/>
				</span>
			</span>
		);
	}
	const shown = summaries.slice(
		0,
		summaries.length > avatarSlots ? avatarSlots - 1 : avatarSlots,
	);
	const more = summaries.length - shown.length;
	return (
		<Popover.Root>
			<Popover.Trigger
				openOnHover
				delay={150}
				closeDelay={150}
				aria-label={`MCP connections for ${agentLabel}`}
				{...stylex.props(local.access, local.stackTrigger)}
			>
				<span aria-hidden="true" {...stylex.props(local.stack)}>
					{shown.map(({ connection }) => (
						<span key={connection.id} {...stylex.props(local.avatar)}>
							<ConnectionAvatar
								label={connection.label}
								url={connection.url}
								logoUrl={connection.logoUrl}
								size={18}
							/>
						</span>
					))}
					{more > 0 ? (
						<span {...stylex.props(local.avatar, local.avatarMore)}>
							+{more}
						</span>
					) : null}
				</span>
				<CaretRightIcon
					size={12}
					aria-hidden="true"
					{...stylex.props(local.stackCaret)}
				/>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner
					side="bottom"
					align="end"
					sideOffset={4}
					collisionPadding={8}
					{...stylex.props(popupStyles.positioner)}
				>
					<Popover.Popup
						className={popupClassName(popupStyles.menu, local.popup)}
					>
						<Popover.Title {...stylex.props(layout.visuallyHidden)}>
							{`MCP connections for ${agentLabel}`}
						</Popover.Title>
						<ul {...stylex.props(local.popupList)}>
							{summaries.map(({ connection, summary, sources: added }) => {
								const catalog = catalogs[connection.id];
								const tools = allowedTools(
									data,
									agentId,
									connection.id,
									catalog?.status === "ready"
										? catalog.data.tools.length
										: undefined,
									sources,
								);
								const from = added.length
									? `Includes rules from ${sourceNames(added)}`
									: "";
								const access = tools ?? summary;
								// One part ("3 tools") fits beside the name; several get their own line.
								const long = access.includes(", ");
								return (
									<li key={connection.id}>
										{renderLink({
											server: connection.id,
											agentId,
											className:
												stylex.props(
													local.popupLink,
													(long || !!from) && local.popupLinkTall,
												).className ?? "",
											children: (
												<>
													<span {...stylex.props(local.popupAvatar)}>
														<ConnectionAvatar
															label={connection.label}
															url={connection.url}
															logoUrl={connection.logoUrl}
															size={20}
														/>
													</span>
													<span
														{...stylex.props(
															local.popupText,
															!long && local.popupTextBeside,
														)}
													>
														<span {...stylex.props(layout.truncate)}>
															{connection.label}
														</span>
														{long ? (
															<span
																data-access-summary="below"
																{...stylex.props(local.popupDetail)}
															>
																{access}
															</span>
														) : (
															<span
																data-access-summary="beside"
																title={summary}
																{...stylex.props(
																	layout.truncate,
																	local.popupDetail,
																	local.popupMeta,
																)}
															>
																{access}
															</span>
														)}
														{from ? (
															<span
																title={from}
																{...stylex.props(
																	layout.truncate,
																	local.popupDetail,
																)}
															>
																{from}
															</span>
														) : null}
													</span>
												</>
											),
										})}
									</li>
								);
							})}
						</ul>
						<div {...stylex.props(popupStyles.separator)} />
						<button
							type="button"
							disabled={busy}
							onClick={onRemove}
							{...stylex.props(
								popupStyles.item,
								local.popupAction,
								popupStyles.danger,
							)}
						>
							<TrashIcon size={16} aria-hidden="true" />
							Remove agent
						</button>
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}

const mobile = "@media (max-width: 760px)";
const coarse = "@media (pointer: coarse)";

const local = stylex.create({
	devices: { display: "flex", flexDirection: "column", gap: space.s5 },
	// A flat heading on the page: the device icon, its name and the fold toggle; the device's
	// own actions show on hover or focus.
	deviceHeader: {
		display: "flex",
		alignItems: "center",
		gap: space.s2,
		minHeight: 32,
		marginBottom: space.s2,
		minWidth: 0,
	},
	deviceIcon: { flexShrink: 0, color: colors.muted },
	deviceTitle: {
		minWidth: 0,
		margin: 0,
		fontSize: text.sectionTitle,
		lineHeight: text.sectionTitleLeading,
		fontWeight: 500,
		overflowWrap: "anywhere",
	},
	deviceActions: { display: "flex", alignItems: "center", gap: 2 },
	caret: {
		transitionProperty: { default: "transform", [reducedMotion]: "none" },
		transitionDuration: "120ms",
	},
	caretClosed: { transform: "rotate(-90deg)" },
	// Equal columns that keep each card at least 200px wide; five across a wide page.
	agentGrid: {
		display: { default: "grid", ":is([hidden])": "none" },
		gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 200px), 1fr))",
		gap: { default: space.s3, [mobile]: space.s2 },
	},
	// One height for every agent, however many connections it has.
	agentCard: {
		position: "relative",
		display: "flex",
		alignItems: "center",
		gap: space.s1,
		boxSizing: "border-box",
		height: { default: 60, [coarse]: 64 },
		minWidth: 0,
		paddingInlineStart: 10,
		paddingInlineEnd: space.s1,
		backgroundColor: colors.surface,
		borderRadius: geometry.cornerCard,
		boxShadow: elevation.low,
	},
	agentText: {
		flex: "1 1 auto",
		display: "flex",
		flexDirection: "column",
		minWidth: 0,
		marginInlineStart: 6,
	},
	agentTitle: {
		display: "flex",
		minWidth: 0,
		margin: 0,
		fontSize: text.body,
		lineHeight: "20px",
		fontWeight: 500,
	},
	// Looks like the plain name; the pencil shows it can be edited.
	renameTrigger: {
		display: "inline-flex",
		alignItems: "center",
		// 12px, so the save button that replaces the pencil sits clear of the edit field.
		gap: space.s2,
		maxWidth: "100%",
		minWidth: 0,
		padding: 0,
		borderStyle: "none",
		borderRadius: geometry.cornerSmall,
		backgroundColor: "transparent",
		color: "inherit",
		fontFamily: "inherit",
		fontSize: "inherit",
		fontWeight: "inherit",
		lineHeight: "inherit",
		textAlign: "start",
		overflowWrap: "anywhere",
		cursor: { default: "pointer", ":disabled": "not-allowed" },
	},
	renameInCard: {
		marginInline: -4,
		paddingInline: 4,
		borderRadius: geometry.cornerSmall,
		backgroundColor: {
			default: "transparent",
			":hover": colors.hoverOverlay,
			":focus-visible": colors.hoverOverlay,
		},
		outline: "none",
	},
	renameIcon: {
		flexShrink: 0,
		color: colors.muted,
		// Shown while the name is hovered or focused; faintly visible without hover.
		opacity: {
			default: 0,
			"@media (hover: none)": 0.6,
			[stylex.when.ancestor(":hover")]: 1,
			[stylex.when.ancestor(":focus-within")]: 1,
		},
	},
	// Action colours; `revealed` hides them until the card or heading is pointed at or focused.
	mutedIcon: {
		color: {
			default: colors.muted,
			":hover": colors.text,
			":focus-visible": colors.text,
		},
	},
	dangerOnHover: {
		color: {
			default: colors.muted,
			":hover": colors.bad,
			":focus-visible": colors.bad,
		},
	},
	// Hidden until the card is pointed at or holds focus; touch screens always show them.
	revealed: {
		opacity: {
			default: 0,
			[stylex.when.ancestor(":hover")]: 1,
			[stylex.when.ancestor(":focus-within")]: 1,
			":focus-visible": 1,
			[coarse]: 1,
		},
		transitionProperty: { default: "opacity", [reducedMotion]: "none" },
		transitionDuration: "120ms",
	},
	term: {
		display: "flex",
		minWidth: 0,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontVariantNumeric: "tabular-nums",
		whiteSpace: "nowrap",
	},
	access: {
		flexShrink: 0,
		display: "flex",
		alignItems: "center",
		gap: 2,
	},
	// A text action, so a card without access keeps room for the agent's name.
	grant: {
		minHeight: { default: 32, [coarse]: 44 },
		paddingInline: 4,
		borderStyle: "none",
		borderRadius: geometry.cornerInset,
		backgroundColor: {
			default: "transparent",
			":hover": colors.hoverOverlay,
			":focus-visible": colors.hoverOverlay,
		},
		color: colors.action,
		fontFamily: "inherit",
		fontSize: 12,
		lineHeight: "16px",
		fontWeight: 500,
		whiteSpace: "nowrap",
		cursor: "pointer",
		outline: "none",
	},
	// Takes no room until the card is pointed at or focused; touch screens always show it.
	hoverOnly: {
		display: {
			default: "none",
			[stylex.when.ancestor(":hover")]: "flex",
			[stylex.when.ancestor(":focus-within")]: "flex",
			[coarse]: "flex",
		},
	},
	// The avatar group and its chevron as one quiet button.
	stackTrigger: {
		gap: 4,
		height: { default: 36, [coarse]: 44 },
		paddingInline: 3,
		borderStyle: "none",
		borderRadius: geometry.cornerInset,
		backgroundColor: {
			default: "transparent",
			":hover": colors.hoverOverlay,
			":focus-visible": colors.hoverOverlay,
			":is([data-popup-open])": colors.hoverOverlay,
		},
		color: colors.muted,
		cursor: "pointer",
		outline: "none",
	},
	stack: { display: "flex", alignItems: "center", paddingInlineStart: 6 },
	// 18px circles overlapping by 6px; a ring in the card colour keeps each edge crisp, and a
	// hairline drawn over the logo lets white marks read on a white card.
	avatar: {
		position: "relative",
		display: "inline-grid",
		placeItems: "center",
		flexShrink: 0,
		width: 18,
		height: 18,
		marginInlineStart: -6,
		borderRadius: "50%",
		overflow: "hidden",
		boxShadow: `0 0 0 2px ${colors.surface}`,
		backgroundColor:
			"color-mix(in srgb, #1c2029 calc(var(--theme-dark) * 100%), #fff)",
		"::after": {
			content: '""',
			position: "absolute",
			inset: 0,
			borderRadius: "50%",
			boxShadow: `inset 0 0 0 1px ${colors.line}`,
			pointerEvents: "none",
		},
	},
	avatarMore: {
		backgroundColor: colors.band,
		color: colors.muted,
		fontSize: 9,
		lineHeight: 1,
		fontWeight: 500,
		fontVariantNumeric: "tabular-nums",
	},
	stackCaret: { flexShrink: 0, color: colors.muted },
	logoImage: {
		display: "block",
		flexShrink: 0,
		objectFit: "contain",
	},
	// Scrolls when a long list would leave the screen.
	popup: {
		minWidth: 248,
		maxHeight: "var(--available-height)",
		overflowY: "auto",
	},
	popupList: { listStyle: "none", margin: 0, padding: 0 },
	// Each connection is a menu-like row linking to its access page.
	popupLink: {
		display: "flex",
		alignItems: "center",
		gap: space.s2,
		minHeight: size.control,
		paddingInline: 10,
		borderRadius: geometry.cornerInset,
		color: colors.text,
		textDecoration: "none",
		outline: "none",
		backgroundColor: {
			default: "transparent",
			":hover": colors.hoverOverlay,
			":focus-visible": colors.hoverOverlay,
		},
	},
	// Several lines of text need their own room inside the hover wash.
	popupLinkTall: { paddingBlock: 4 },
	popupAvatar: {
		display: "inline-grid",
		placeItems: "center",
		flexShrink: 0,
		width: 20,
		height: 20,
		borderRadius: "50%",
		overflow: "hidden",
	},
	// The connection's name, its access and any source that adds to it, read in that order.
	popupText: {
		flex: "1 1 auto",
		display: "grid",
		gridTemplateColumns: "minmax(0, 1fr)",
		alignItems: "center",
		minWidth: 0,
	},
	popupTextBeside: {
		gridTemplateColumns: "minmax(0, 1fr) auto",
		columnGap: space.s2,
	},
	popupDetail: {
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		fontVariantNumeric: "tabular-nums",
	},
	// Beside the name, centred on the row when a source line sits under the name.
	popupMeta: {
		gridColumn: 2,
		gridRow: "1 / span 2",
		maxWidth: 120,
	},
	popupAction: {
		width: "100%",
		borderStyle: "none",
		backgroundColor: {
			default: "transparent",
			":hover": colors.badTint,
			":focus-visible": colors.badTint,
		},
		fontFamily: "inherit",
		fontSize: "inherit",
		lineHeight: "inherit",
		textAlign: "start",
	},
	empty: {
		gridColumn: "1 / -1",
		margin: 0,
		paddingBlock: space.s2,
		color: colors.muted,
		fontSize: text.body,
	},
});
