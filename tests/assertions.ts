import assert from "node:assert/strict";
import { onTestFinished, vi } from "vitest";

/** Assert fixture prerequisites before using their values. */
export function defined<T>(value: T | null | undefined): T {
	assert.ok(value !== null && value !== undefined, "Expected a fixture value");
	return value;
}

/**
 * Capture one console method for the rest of the current test, which exercises
 * a logged failure. The test asserts the returned calls instead of printing them.
 */
export function capturedLogs(method: "warn" | "error") {
	const spy = vi.spyOn(console, method).mockImplementation(() => {});
	onTestFinished(() => spy.mockRestore());
	return () => spy.mock.calls;
}
