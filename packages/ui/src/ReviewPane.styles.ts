import * as stylex from "@stylexjs/stylex";
import {
	colors,
	elevation,
	geometry,
	space,
	text,
	typeScale,
} from "./tokens.stylex";

const mobile = "@media (max-width: 760px)";
const wide = "@media (min-width: 1100px)";
const reducedMotion = "@media (prefers-reduced-motion: reduce)";
const pulse = stylex.keyframes({
	"0%, 100%": { opacity: 0.45 },
	"50%": { opacity: 1 },
});
/** The list card's inner padding; a flat empty list keeps its top so the toolbar stays put. */
const panelInset = space.s1;

/** Shared master/detail split-pane styles for ApprovalPanel and ToolReviewPanel. */
export const reviewPane = stylex.create({
	layout: {
		display: "grid",
		gridTemplateColumns: "minmax(0, 1fr)",
		gap: space.s4,
		alignItems: "start",
		fontFamily: geometry.fontSans,
	},
	// List beside the review on wide screens; on phones the review replaces the list.
	layoutReviewing: {
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			[wide]: "minmax(0, 2fr) minmax(0, 3fr)",
		},
	},
	panel: {
		minWidth: 0,
		backgroundColor: colors.surface,
		color: colors.text,
		borderRadius: geometry.cornerCard,
		padding: panelInset,
		boxShadow: elevation.low,
	},
	// An empty list sits flat on the page, at the card's top inset, so nothing above it moves.
	panelFlat: { minWidth: 0, paddingTop: panelInset },
	list: { listStyle: "none", margin: 0, padding: 0 },
	item: {
		borderRadius: geometry.cornerInset,
		overflow: "hidden",
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: space.s3,
		minHeight: 56,
		boxSizing: "border-box",
		padding: {
			default: `8px ${space.s3}`,
			[mobile]: `8px ${space.s2}`,
		},
		color: colors.text,
		textDecoration: "none",
		backgroundColor: {
			default: "transparent",
			":hover": colors.hoverOverlay,
			":focus-visible": colors.hoverOverlay,
		},
		outlineOffset: -2,
	},
	rowSelected: {
		backgroundColor: {
			default: colors.actionTint,
			":hover": colors.actionTint,
			":focus-visible": colors.actionTint,
		},
	},
	message: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		gap: space.s3,
		margin: 0,
		padding: { default: space.s4, [mobile]: space.s3 },
	},
	// Loading rows draw the real row's parts as quiet fills.
	placeholderList: { pointerEvents: "none", userSelect: "none" },
	placeholder: {
		backgroundColor: colors.lineTint,
		backgroundImage: "none",
		borderColor: "transparent",
		boxShadow: "none",
		color: "transparent",
		// High contrast would drop the fill and show the hidden labels.
		forcedColorAdjust: "none",
		animationName: { default: pulse, [reducedMotion]: "none" },
		animationDuration: "1.4s",
		animationIterationCount: "infinite",
	},
	// A bar inside a real text line, so the line keeps its own height.
	placeholderLine: {
		display: "inline-block",
		verticalAlign: "middle",
		height: "0.6em",
		maxWidth: "100%",
		borderRadius: geometry.cornerSmall,
	},
	placeholderWidth: (em: number) => ({ width: `${em}em` }),
	review: {
		position: { default: "static", [wide]: "sticky" },
		top: "var(--page-padding)",
	},
	reviewHeader: {
		display: "flex",
		alignItems: "center",
		flexWrap: "wrap",
		gap: `${space.s1} ${space.s2}`,
		padding: {
			default: `6px ${space.s3} 6px 6px`,
			[mobile]: `6px ${space.s2} 6px ${space.s1}`,
		},
		borderBottomWidth: 1,
		borderBottomStyle: "solid",
		borderBottomColor: colors.line,
	},
	back: { textDecoration: "none" },
	backLabel: { display: { default: "none", [mobile]: "inline" } },
	reviewTitle: {
		flex: "1 1 0",
		minWidth: 0,
		margin: 0,
		fontSize: text.sectionTitle,
		lineHeight: text.sectionTitleLeading,
		fontWeight: 500,
		overflowWrap: "anywhere",
	},
	reviewBody: {
		display: "grid",
		gap: space.s3,
		padding: space.s3,
		minWidth: 0,
	},
	subheading: {
		margin: 0,
		fontSize: text.body,
		lineHeight: typeScale.leading13,
		fontWeight: 500,
	},
	code: {
		boxSizing: "border-box",
		width: "100%",
		margin: 0,
		minWidth: 0,
		maxHeight: "min(420px, 50dvh)",
		overflow: "auto",
		padding: space.s3,
		borderRadius: geometry.corner,
		backgroundColor: colors.insetTint,
		fontFamily: geometry.fontMono,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
	},
	errorText: {
		margin: 0,
		color: colors.bad,
		fontSize: text.body,
		lineHeight: text.bodyLeading,
		overflowWrap: "anywhere",
	},
	// Compact segmented filter bar shared by ApprovalPanel and ActivityPanel.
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
		fontWeight: 500,
		whiteSpace: "nowrap",
		cursor: "pointer",
		outline: "none",
	},
	segmentSelected: {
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
});
