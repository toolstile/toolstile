import { useMemo } from "react";
import { markdownText } from "./markdown";

/** One line of plain text from Markdown; the React renderer is not loaded for it. */
export function MarkdownPreview({
	source,
	className,
}: {
	source: string;
	className?: string;
}) {
	const text = useMemo(() => markdownText(source), [source]);
	return (
		<span className={className} title={text}>
			{text}
		</span>
	);
}
