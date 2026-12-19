import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import * as stylex from "@stylexjs/stylex";
import type { ComponentPropsWithoutRef, Ref } from "react";
import { controls } from "./Control.styles";
import { layout } from "./Layout.styles";
import { colors } from "./tokens.stylex";

type SearchFieldProps = Omit<
	ComponentPropsWithoutRef<"input">,
	"type" | "className" | "style"
> & {
	label?: string;
	inputRef?: Ref<HTMLInputElement>;
	containerStyle?: stylex.StyleXStyles;
	inputStyle?: stylex.StyleXStyles;
	iconSize?: number;
};

/** Compact search input with a leading magnifying glass icon. */
export function SearchField({
	label,
	inputRef,
	containerStyle,
	inputStyle,
	iconSize = 15,
	...props
}: SearchFieldProps) {
	const inner = (
		<>
			{label ? (
				<span {...stylex.props(layout.visuallyHidden)}>{label}</span>
			) : null}
			<MagnifyingGlassIcon
				size={iconSize}
				aria-hidden="true"
				{...stylex.props(styles.icon)}
			/>
			<input
				ref={inputRef}
				type="search"
				{...props}
				{...stylex.props(controls.input, styles.input, inputStyle)}
			/>
		</>
	);
	return label ? (
		<label {...stylex.props(styles.wrap, containerStyle)}>{inner}</label>
	) : (
		<span {...stylex.props(styles.wrap, containerStyle)}>{inner}</span>
	);
}

const styles = stylex.create({
	wrap: {
		position: "relative",
		display: "flex",
		alignItems: "center",
		minWidth: 0,
	},
	icon: {
		position: "absolute",
		insetInlineStart: 12,
		// Centred even when a caller changes the wrapper's display.
		top: "50%",
		transform: "translateY(-50%)",
		color: colors.muted,
		pointerEvents: "none",
	},
	input: {
		paddingInlineStart: 34,
	},
});
