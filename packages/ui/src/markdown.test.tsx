import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "./test-helpers";
import { ConnectionMark } from "./ConnectionMark";
import { ConnectorLogo } from "./ConnectorLogo";
import { MarkdownContent } from "./MarkdownContent";
import { MarkdownPreview } from "./MarkdownPreview";
import { markdownText, markdownUrl } from "./markdown";

describe("shared Markdown & connection artwork", () => {
	it("produces readable previews and sanitizes Markdown content", () => {
		expect(
			markdownText(
				"**Purpose:** Retrieve `content` from [the editor](https://example.com).\n\n- **Read** it\n- ~~Old~~ text",
			),
		).toBe("Purpose: Retrieve content from the editor. Read it Old text");
		expect(
			markdownText("| Name | State |\n| --- | --- |\n| **One** | `Ready` |"),
		).toBe("Name State One Ready");
		expect(
			renderToStaticMarkup(
				<MarkdownPreview source="**Purpose:** Read `content`" />,
			),
		).toContain('title="Purpose: Read content"');
		const output = renderToStaticMarkup(
			<MarkdownContent>
				{
					"**Purpose:** Read `content`\n\n[Safe](https://example.com) [bad](javascript:alert) [entity](javascript&#58;alert)\n\n<img src=x onerror=alert(1)>\n\n![tracker](https://attacker.test/pixel)\n\n```sh\necho safe\n```"
				}
			</MarkdownContent>,
		);
		expect(output).toContain("<strong>Purpose:</strong>");
		expect(output).toContain('href="https://example.com"');
		expect(output).not.toMatch(
			/<img|<script|href="javascript|src="https:\/\/attacker/,
		);
		expect(output).toContain("&lt;img");
	});

	it.each([
		"javascript:alert(1)",
		" javascript:alert(1)",
		"data:text/html,unsafe",
		"//attacker.test",
		"https:\\attacker.test",
		"java\tscript:alert(1)",
	])("rejects unsafe URL %s", (value) => expect(markdownUrl(value)).toBe(""));

	it("renders same-origin ConnectorLogo lazily/eagerly and falls back for unsafe URLs", () => {
		const url = "/connector-logos/docs-0123456789abcdef.svg";
		const lazy = renderToStaticMarkup(<ConnectorLogo logoUrl={url} />);
		expect(lazy).toContain(`src="${url}"`);
		expect(lazy).toContain('loading="lazy"');
		expect(
			renderToStaticMarkup(<ConnectorLogo logoUrl={url} eager />),
		).toContain('loading="eager"');
		for (const bad of [
			"data:image/svg+xml,%3Csvg%3E",
			"https://attacker.example/logo.svg",
			"javascript:alert(1)",
			null,
		])
			expect(
				renderToStaticMarkup(<ConnectorLogo logoUrl={bad} />),
			).not.toContain("<img");
		expect(
			renderToStaticMarkup(
				<ConnectionMark label="Docs" url="https://a.example" logoUrl={url} />,
			),
		).toContain("<img");
		expect(
			renderToStaticMarkup(
				<ConnectionMark label="Docs" url="https://a.example" />,
			),
		).toContain(">D<");
	});
});
