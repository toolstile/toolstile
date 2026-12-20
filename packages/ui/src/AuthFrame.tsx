import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { AppMark } from "./AgentMark";
import { Brand, JunctionMark } from "./Brand";
import { GitHubMark, LinearMark, PostgresMark } from "./marks";
import type { SetupClient } from "./setup-contract";
import { colors, geometry, text } from "./tokens.stylex";

const phone = "@media (max-width: 899px)";
// Two columns need room for the story beside the form.
const split = "@media (min-width: 1100px)";
const forcedColors = "@media (forced-colors: active)";

/**
 * Account-page frame. Sign-in, sign-up, recovery and device approval render their content in
 * one narrow column, flat on the page. From 1100px a story panel sits beside it: the promise in
 * one sentence over a diagram of agent apps routed through Toolstile to connections. Narrower
 * screens get the column alone, under the lockup.
 */
export function AuthFrame({
	children,
	footer,
	wide = false,
}: {
	children: ReactNode;
	/** Quiet line under the content, such as legal links. */
	footer?: ReactNode;
	/** A wider column, for content such as a row of tabs. */
	wide?: boolean;
}) {
	return (
		<div {...stylex.props(frame.layout)}>
			<aside aria-label="Toolstile" {...stylex.props(frame.story)}>
				<div {...stylex.props(frame.storyBody)}>
					<a
						href="/"
						aria-label="Toolstile home"
						{...stylex.props(frame.home, frame.storyHome)}
					>
						<Brand />
					</a>
					<p {...stylex.props(frame.headline)}>
						One endpoint for every agent. Access you decide.
					</p>
					<p {...stylex.props(frame.support)}>
						Connect your MCP servers once, then choose exactly what each agent
						can reach.
					</p>
					<RouteDiagram />
				</div>
			</aside>
			<div {...stylex.props(frame.formPanel)}>
				<span aria-hidden="true" {...stylex.props(frame.spare)} />
				<header
					{...stylex.props(frame.column, wide && frame.wide, frame.header)}
				>
					<a href="/" aria-label="Toolstile home" {...stylex.props(frame.home)}>
						<Brand />
					</a>
				</header>
				<main {...stylex.props(frame.column, wide && frame.wide)}>
					{children}
				</main>
				{footer && (
					<footer
						{...stylex.props(frame.column, wide && frame.wide, frame.footer)}
					>
						{footer}
					</footer>
				)}
				<span aria-hidden="true" {...stylex.props(frame.spare)} />
			</div>
		</div>
	);
}

/** Content block inside the frame; it fills the column. */
export const authFrame = stylex.create({
	card: { width: "100%", minWidth: 0, color: colors.text },
});

const boxWidth = 480;
const boxHeight = 280;
const rows = [35, 105, 175, 245];
const middle = boxHeight / 2;
const tileSize = 40;
type Tile = { client: SetupClient } | { mark: typeof GitHubMark };
const agentTiles: Tile[] = [
	{ client: "claude-code" },
	{ client: "codex" },
	{ client: "cursor" },
	{ client: "chatgpt" },
];
const connectionTiles: Tile[] = [
	{ mark: GitHubMark },
	{ mark: LinearMark },
	{ client: "slackbot" },
	{ mark: PostgresMark },
];
const inbound = (y: number) => `M62 ${y}C140 ${y} 130 ${middle} 206 ${middle}`;
const outbound = (y: number) =>
	`M274 ${middle}C350 ${middle} 340 ${y} 418 ${y}`;
const percent = (value: number, of: number) => `${(value / of) * 100}%`;

function Logo({ item, size }: { item: Tile; size: number }) {
	return "client" in item ? (
		<AppMark client={item.client} size={size} />
	) : (
		<span {...stylex.props(diagram.tile, diagram.size(size))}>
			<item.mark size={Math.round(size * 0.6)} />
		</span>
	);
}

/** Static illustration of agent apps routed through the Toolstile gateway to MCP connections. */
function RouteDiagram() {
	return (
		<div aria-hidden="true" {...stylex.props(diagram.root)}>
			<svg
				aria-hidden="true"
				viewBox={`0 0 ${boxWidth} ${boxHeight}`}
				{...stylex.props(diagram.svg)}
			>
				{rows.map((y) => (
					<path key={`in-${y}`} d={inbound(y)} />
				))}
				{rows.map((y) => (
					<path key={`out-${y}`} d={outbound(y)} />
				))}
			</svg>
			{agentTiles.map((item, i) => (
				<span
					key={`agent-${rows[i]}`}
					{...stylex.props(
						diagram.spot,
						diagram.at(percent(40, boxWidth), percent(rows[i], boxHeight)),
					)}
				>
					<Logo item={item} size={tileSize} />
				</span>
			))}
			<span {...stylex.props(diagram.gateway)}>
				<JunctionMark width={34} />
			</span>
			{connectionTiles.map((item, i) => (
				<span
					key={`conn-${rows[i]}`}
					{...stylex.props(
						diagram.spot,
						diagram.at(percent(440, boxWidth), percent(rows[i], boxHeight)),
					)}
				>
					<Logo item={item} size={tileSize} />
				</span>
			))}
		</div>
	);
}

const frame = stylex.create({
	layout: {
		minHeight: "100dvh",
		display: "grid",
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			[split]: "minmax(0, 11fr) minmax(480px, 10fr)",
		},
		backgroundColor: colors.page,
		color: colors.text,
		// Account screens keep their 14px reading size under the 13px dashboard root.
		fontSize: 14,
		lineHeight: 1.5,
	},
	// One soft step off the page, with a hairline against the form panel.
	story: {
		display: { default: "none", [split]: "flex" },
		flexDirection: "column",
		minWidth: 0,
		padding: "48px clamp(32px, 4vw, 64px)",
		// The card surface beside the page tone, so the two columns separate by tone, not a rule.
		backgroundColor: colors.surface,
	},
	storyBody: {
		flexGrow: 1,
		display: "flex",
		flexDirection: "column",
		alignItems: "center",
		justifyContent: "center",
		paddingBlock: 32,
		textAlign: "center",
	},
	headline: {
		margin: 0,
		color: colors.text,
		maxWidth: "16em",
		fontSize: "clamp(28px, 2.6vw, 36px)",
		lineHeight: 1.15,
		letterSpacing: "-0.02em",
		fontWeight: 600,
		textWrap: "balance",
	},
	support: {
		margin: "16px 0 0",
		maxWidth: "36ch",
		color: colors.muted,
		fontSize: 16,
		lineHeight: "24px",
		textWrap: "balance",
	},
	formPanel: {
		minWidth: 0,
		display: "flex",
		flexDirection: "column",
		alignItems: "center",
		padding: { default: "48px 24px 32px", [phone]: "16px 20px 24px" },
	},
	// Spare height splits evenly above and below the column.
	spare: { flexGrow: { default: 1, [phone]: 0 } },
	column: {
		width: "100%",
		maxWidth: { default: 320, [phone]: "none" },
		minWidth: 0,
	},
	wide: { maxWidth: { default: 400, [phone]: "none" } },
	// The story panel carries the lockup when it shows.
	header: {
		display: { default: "flex", [split]: "none" },
		justifyContent: "center",
		marginBottom: 16,
	},
	storyHome: { marginBottom: 32 },
	home: {
		display: "inline-flex",
		alignItems: "center",
		minHeight: 44,
		borderRadius: geometry.corner,
		outlineWidth: 2,
		outlineStyle: { default: "none", ":focus-visible": "solid" },
		outlineColor: colors.action,
		outlineOffset: 4,
	},
	footer: {
		display: "flex",
		justifyContent: "center",
		marginTop: 40,
		color: colors.muted,
		fontSize: text.meta,
		lineHeight: text.metaLeading,
		textAlign: "center",
	},
});

const diagram = stylex.create({
	root: {
		display: { default: "block", [forcedColors]: "none" },
		position: "relative",
		width: "100%",
		maxWidth: 500,
		aspectRatio: `${boxWidth} / ${boxHeight}`,
		marginTop: 56,
	},
	svg: {
		position: "absolute",
		inset: 0,
		width: "100%",
		height: "100%",
		overflow: "visible",
		fill: "none",
		stroke: colors.lineStrong,
		strokeWidth: 1.25,
		strokeLinecap: "round",
	},
	spot: {
		position: "absolute",
		marginLeft: -tileSize / 2,
		marginTop: -tileSize / 2,
		borderRadius: geometry.cornerInset,
	},
	at: (left: string, top: string) => ({ left, top }),
	// Matches AppMark's tile: white in light, the raised dark tile in dark.
	tile: {
		display: "grid",
		placeItems: "center",
		boxSizing: "border-box",
		backgroundColor:
			"color-mix(in srgb, #1c2029 calc(var(--theme-dark) * 100%), #fff)",
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: colors.line,
		borderRadius: geometry.cornerInset,
		color: colors.text,
	},
	size: (value: number) => ({ width: value, height: value }),
	// The one cobalt fill on the page besides the submit button.
	gateway: {
		position: "absolute",
		left: "50%",
		top: "50%",
		width: 68,
		height: 68,
		marginLeft: -34,
		marginTop: -34,
		display: "grid",
		placeItems: "center",
		borderRadius: 14,
		backgroundColor: colors.actionFill,
		color: "#fff",
		boxShadow: `0 0 0 6px color-mix(in srgb, ${colors.actionFill} 14%, transparent)`,
	},
});
