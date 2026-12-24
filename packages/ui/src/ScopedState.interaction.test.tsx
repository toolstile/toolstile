// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type LoadedScope, useLoaded } from "./ScopedState";
import {
	click,
	findButton,
	flush,
	renderDom,
	setTabHidden,
	setupDomCleanup,
} from "./test-helpers";

setupDomCleanup();
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	setTabHidden(false);
	vi.useRealTimers();
});

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function Panel({
	scope,
	load,
	id = "list",
	poll,
}: {
	scope: LoadedScope;
	load(): Promise<string>;
	id?: string;
	poll?: number;
}) {
	const { current, latest, refreshing, refresh } = useLoaded<string>({
		scope,
		key: id,
		load,
		failure: "Not loaded.",
		poll,
	});
	return (
		<>
			<output>
				{current?.error ?? current?.data ?? "Loading"}
				{refreshing ? " (refreshing)" : ""}
			</output>
			<p>{latest?.data}</p>
			<button type="button" onClick={() => void refresh()}>
				Refresh
			</button>
		</>
	);
}
const shown = (container: HTMLElement) =>
	container.querySelector("output")?.textContent;

it("keeps panels and users with the same key apart", async () => {
	const never = () => new Promise<string>(() => undefined);
	const view = await renderDom(
		<Panel scope={["one", "user-1"]} load={async () => "first"} />,
	);
	expect(shown(view.container)).toBe("first");
	await view.rerender(<Panel scope={["two", "user-1"]} load={never} />);
	expect(shown(view.container)).toBe("Loading");
	expect(view.container.querySelector("p")?.textContent).toBe("");
	await view.rerender(<Panel scope={["one", "user-2"]} load={never} />);
	expect(shown(view.container)).toBe("Loading");
	await view.rerender(<Panel scope={["one", "user-1"]} load={never} />);
	expect(shown(view.container)).toBe("first");
});

it("keeps the list in place while it refreshes, and drops it for the next visit", async () => {
	const load = vi.fn(async () => "before");
	const panel = <Panel scope={["one", "user-1"]} load={load} />;
	const view = await renderDom(panel);
	expect(shown(view.container)).toBe("before");

	let finish: (value: string) => void = () => undefined;
	load.mockImplementation(
		() =>
			new Promise<string>((resolve) => {
				finish = resolve;
			}),
	);
	await click(findButton(view.container, "Refresh"));
	await flush();
	expect(shown(view.container)).toBe("before (refreshing)");

	// Leaving and coming back before the new list arrives.
	await view.rerender(null);
	await view.rerender(panel);
	expect(shown(view.container)).toBe("Loading");
	finish("after");
	await flush();
	expect(shown(view.container)).toBe("after");
	await view.rerender(null);
	await view.rerender(panel);
	expect(shown(view.container)).toBe("after");
});

it("drops the scope's other keys on refresh and never brings them back when it fails", async () => {
	const load = vi.fn(async () => "before");
	const panel = (id: string) => (
		<Panel scope={["one", "user-1"]} load={load} id={id} />
	);
	const view = await renderDom(panel("history"));
	await view.rerender(panel("pending"));
	load.mockRejectedValue(new Error("offline"));
	await click(findButton(view.container, "Refresh"));
	await flush();
	expect(shown(view.container)).toBe("Not loaded.");
	// This view may still draw what it had, beside the error.
	expect(view.container.querySelector("p")?.textContent).toBe("before");

	load.mockImplementation(() => new Promise(() => undefined));
	for (const id of ["history", "pending"]) {
		await view.rerender(null);
		await view.rerender(panel(id));
		expect(shown(view.container)).toBe("Loading");
	}
});

it("recovers by itself when the reload after a change fails", async () => {
	const load = vi.fn(async () => "before");
	const { container } = await renderDom(
		<Panel scope={["one", "user-1"]} load={load} poll={10_000} />,
	);
	load.mockRejectedValue(new Error("offline"));
	await click(findButton(container, "Refresh"));
	await flush();
	expect(shown(container)).toBe("Not loaded.");

	// The next try keeps the error in place instead of flashing the old list.
	let finish: (value: string) => void = () => undefined;
	load.mockImplementation(
		() =>
			new Promise<string>((resolve) => {
				finish = resolve;
			}),
	);
	await wait(10_000);
	expect(load).toHaveBeenCalledTimes(3);
	expect(shown(container)).toBe("Not loaded.");
	finish("after");
	await flush();
	expect(shown(container)).toBe("after");
});

it("polls only while the tab is visible, loads on return and keeps the last result on failure", async () => {
	const load = vi.fn(async () => "one");
	const view = await renderDom(
		<Panel scope={["one", "user-1"]} load={load} poll={10_000} />,
	);
	expect(load).toHaveBeenCalledTimes(1);
	load.mockResolvedValue("two");
	await wait(10_000);
	expect(load).toHaveBeenCalledTimes(2);
	expect(shown(view.container)).toBe("two");

	load.mockRejectedValue(new Error("offline"));
	await wait(10_000);
	expect(load).toHaveBeenCalledTimes(3);
	expect(shown(view.container)).toBe("two");

	await act(async () => setTabHidden(true));
	await wait(60_000);
	expect(load).toHaveBeenCalledTimes(3);

	load.mockResolvedValue("three");
	await act(async () => setTabHidden(false));
	await flush();
	expect(load).toHaveBeenCalledTimes(4);
	expect(shown(view.container)).toBe("three");
});
