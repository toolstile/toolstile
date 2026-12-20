import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { controls } from "./Control.styles";
import { layout } from "./Layout.styles";
import { reviewPane } from "./ReviewPane.styles";

/** Shared error / loading state for split-pane list and detail views. */
export function ReviewPaneState({
	error,
	loadingLabel,
	onRetry,
	variant = "list",
}: {
	error?: ReactNode;
	loadingLabel: string;
	onRetry?: () => void;
	variant?: "list" | "detail";
}) {
	const box = variant === "detail" ? reviewPane.reviewBody : reviewPane.message;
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
	return (
		<p role="status" {...stylex.props(box, layout.meta)}>
			{loadingLabel}
		</p>
	);
}
