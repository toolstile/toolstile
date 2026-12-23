import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { controls } from "./Control.styles";
import { layout } from "./Layout.styles";
import { reviewPane } from "./ReviewPane.styles";

type StateProps = {
	error?: ReactNode;
	loadingLabel: string;
	onRetry?: () => void;
};

/**
 * Shared error / loading state for split-pane list and detail views. A loading list draws
 * `placeholder`: rows built from the same row parts as the loaded list, so they land where the
 * real rows will. The loading label stays announced but is not drawn.
 */
export function ReviewPaneState(
	props: StateProps &
		({ variant: "detail" } | { variant?: "list"; placeholder: ReactNode }),
) {
	const { error, loadingLabel, onRetry } = props;
	const box =
		props.variant === "detail" ? reviewPane.reviewBody : reviewPane.message;
	if (error)
		return (
			<div role="alert" {...stylex.props(box)}>
				<p {...stylex.props(reviewPane.errorText)}>{error}</p>
				{onRetry ? (
					<button
						type="button"
						{...stylex.props(controls.button)}
						onClick={onRetry}
					>
						Try again
					</button>
				) : null}
			</div>
		);
	if (props.variant === "detail")
		return (
			<p role="status" {...stylex.props(box, layout.meta)}>
				{loadingLabel}
			</p>
		);
	return (
		<>
			<p role="status" {...stylex.props(layout.visuallyHidden)}>
				{loadingLabel}
			</p>
			<div
				aria-hidden="true"
				inert
				{...stylex.props(reviewPane.placeholderList)}
			>
				{props.placeholder}
			</div>
		</>
	);
}

/**
 * A placeholder bar inside a real row's text line; `width` is in ems of that line. The outer
 * span holds the line box, also when a flex parent makes it an item.
 */
export function PlaceholderLine({ width }: { width: number }) {
	return (
		<span>
			<span
				{...stylex.props(
					reviewPane.placeholder,
					reviewPane.placeholderLine,
					reviewPane.placeholderWidth(width),
				)}
			/>
		</span>
	);
}
