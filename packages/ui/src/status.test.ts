import { describe, expect, it } from "vitest";
import {
	connectionNeedsSignIn,
	connectionStatus,
	connectionUnreachable,
	defaultAccessConnection,
	readServerAddress,
	sameServerAddress,
	specificMessage,
	toolsLoadable,
} from "./status";

describe("connection status helpers", () => {
	it.each([
		["needs attention", "passed", "reachable"],
		["configured", "passed", "reachable"],
		["reachable", "failed", "needs attention"],
		["reachable", undefined, "reachable"],
		["authentication required", "passed", "authentication required"],
		["authentication required", "failed", "authentication required"],
	] as const)("connectionStatus(%s, %s) -> %s", (status, check, expected) => {
		expect(connectionStatus(status, check)).toBe(expected);
	});

	it("checks unreachable, sign-in, loadable, defaultAccessConnection, and specificMessage", () => {
		expect(connectionUnreachable("Needs attention ")).toBe(true);
		expect(connectionUnreachable("authentication required")).toBe(false);
		expect(
			connectionNeedsSignIn({
				status: "authentication required",
				authentication: "oauth",
			}),
		).toBe(true);
		expect(
			connectionNeedsSignIn({
				status: "authenticated",
				authentication: "oauth",
			}),
		).toBe(false);
		expect(
			connectionNeedsSignIn({
				status: "authentication required",
				authentication: "headers",
			}),
		).toBe(false);
		expect(toolsLoadable("reachable")).toBe(true);
		expect(toolsLoadable(" Authenticated ")).toBe(true);
		for (const s of [
			"authentication required",
			"needs attention",
			"configured",
			"approval pending",
		])
			expect(toolsLoadable(s)).toBe(false);
		const broken = { id: "a", status: "needs attention" };
		const working = { id: "b", status: "reachable" };
		expect(defaultAccessConnection([broken, working])).toBe(working);
		expect(defaultAccessConnection([broken])).toBe(broken);
		expect(defaultAccessConnection([])).toBeUndefined();
		expect(specificMessage(new Error("Internal server error"))).toBeUndefined();
		expect(specificMessage("Failed to fetch")).toBeUndefined();
		expect(specificMessage(new Error("Start the address with https://"))).toBe(
			"Start the address with https://",
		);
	});
});

describe("server address parsing", () => {
	it("normalizes, validates length/scheme, and compares addresses", () => {
		expect(readServerAddress("  mcp.deepwiki.com/mcp ")).toEqual({
			url: "https://mcp.deepwiki.com/mcp",
		});
		expect(readServerAddress("http://example.com/mcp")).toEqual({
			url: "http://example.com/mcp",
		});
		expect(readServerAddress(" ").error).toMatch(/Enter the MCP server/);
		expect(readServerAddress("javascript:alert(1)").error).toBe(
			"Start the address with https://.",
		);
		expect(readServerAddress("ftp://example.com").error).toBe(
			"Start the address with https://.",
		);
		expect(readServerAddress("not a url").error).toMatch(/full address/);
		const bare = `example.com/${"a".repeat(2029)}`;
		expect(readServerAddress(bare).error).toMatch(/too long/);
		expect(readServerAddress(bare.slice(0, -1)).error).toBeUndefined();
		expect(
			sameServerAddress(
				"https://mcp.deepwiki.com/mcp",
				"https://MCP.deepwiki.com/mcp/",
			),
		).toBe(true);
		expect(
			sameServerAddress(
				"https://mcp.deepwiki.com/mcp",
				"https://mcp.deepwiki.com/sse",
			),
		).toBe(false);
	});
});
