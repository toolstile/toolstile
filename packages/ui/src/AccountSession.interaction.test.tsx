// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
	renderDom,
	setTabHidden,
	setupDomCleanup,
	typeInto,
} from "./test-helpers";
import { useAccountSession } from "./AccountSession";
import { AccountSessionBoundary } from "./AccountSessionBoundary";

setupDomCleanup();
afterEach(() => vi.unstubAllGlobals());

const check = async () => true;
function Status() {
	return <output>{useAccountSession(check).status}</output>;
}
const settle = () =>
	act(async () => {
		for (let i = 0; i < 12; i++) await Promise.resolve();
	});

it("checks a signed-out answer again on the next mount and reuses a signed-in one", async () => {
	const signedIn = () =>
		Response.json({ session: { id: "fixture" }, user: { id: "fixture-user" } });
	const request = vi.fn(async () => Response.json(null));
	vi.stubGlobal("fetch", request);
	const view = await renderDom(<Status />);
	await settle();
	expect(view.container.textContent).toBe("anonymous");

	// Signing in, then moving to another page that reads the session.
	request.mockImplementation(async () => signedIn());
	await view.rerender(null);
	await view.rerender(<Status />);
	await settle();
	expect(view.container.textContent).toBe("authenticated");
	expect(request).toHaveBeenCalledTimes(2);

	await view.rerender(null);
	await view.rerender(<Status />);
	await settle();
	expect(view.container.textContent).toBe("authenticated");
	expect(request).toHaveBeenCalledTimes(2);
});

const session = (id: string) =>
	Response.json({ session: { id: "fixture" }, user: { id } });
/** Leaves the tab and comes back to it. */
const returnToTab = async () => {
	await act(async () => {
		setTabHidden(true);
		setTabHidden(false);
	});
	await settle();
};
let allowed: () => Promise<boolean> = async () => true;
const access = () => allowed();
function Page() {
	const session = useAccountSession(access);
	return (
		<AccountSessionBoundary
			session={session}
			authenticated={
				<label>
					{session.userId}
					<input />
				</label>
			}
		>
			Signed out
		</AccountSessionBoundary>
	);
}

it("keeps the page and unsaved edits when a check fails, then notices a revoked session", async () => {
	allowed = async () => true;
	const request = vi.fn(async () => session("user-1"));
	vi.stubGlobal("fetch", request);
	const { container } = await renderDom(<Page />);
	await settle();
	const input = container.querySelector("input");
	await typeInto(input as HTMLInputElement, "unsaved");

	for (const outage of [
		async () => Promise.reject(new TypeError("offline")),
		async () => new Response("", { status: 503 }),
	]) {
		request.mockImplementation(outage);
		await returnToTab();
		expect(container.querySelector("input")).toBe(input);
		expect(input?.value).toBe("unsaved");
	}
	expect(request).toHaveBeenCalledTimes(3);

	request.mockImplementation(async () => Response.json(null));
	await returnToTab();
	expect(container.textContent).toBe("Signed out");
});

it("checks again by itself after a failed check", async () => {
	vi.useFakeTimers();
	try {
		allowed = async () => true;
		const request = vi.fn(async () => session("user-1"));
		vi.stubGlobal("fetch", request);
		const { container } = await renderDom(<Page />);
		await settle();
		request.mockImplementation(async () => new Response("", { status: 503 }));
		await returnToTab();
		request.mockImplementation(async () => new Response("", { status: 401 }));
		await act(() => vi.advanceTimersByTimeAsync(15_000));
		expect(container.textContent).toBe("Signed out");
		const calls = request.mock.calls.length;
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(request).toHaveBeenCalledTimes(calls);
	} finally {
		vi.useRealTimers();
	}
});

it("notices a revoked session while the tab stays open", async () => {
	vi.useFakeTimers();
	try {
		allowed = async () => true;
		const request = vi.fn(async () => session("user-1"));
		vi.stubGlobal("fetch", request);
		const { container } = await renderDom(<Page />);
		await settle();
		request.mockImplementation(async () => Response.json(null));
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(container.textContent).toBe("Signed out");
	} finally {
		vi.useRealTimers();
	}
});

it("leaves the page when access is refused", async () => {
	allowed = async () => true;
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => session("user-1")),
	);
	const { container } = await renderDom(<Page />);
	await settle();
	allowed = async () => false;
	await returnToTab();
	expect(container.textContent).toBe("Signed out");
});

it("drops the last user's page and results when someone else signed in", async () => {
	allowed = async () => true;
	const request = vi.fn(async () => session("user-1"));
	vi.stubGlobal("fetch", request);
	const { container, queryClient } = await renderDom(<Page />);
	await settle();
	queryClient.setQueryData(["loaded", "user-1", "list"], "private");

	// The new user is known even though the access check fails, so the old page must not stay.
	request.mockImplementation(async () => session("user-2"));
	allowed = async () => Promise.reject(new Error("unavailable"));
	await returnToTab();
	expect(container.querySelector("input")).toBeNull();
	expect(container.textContent).toContain("Unable to check your session.");
	expect(
		queryClient.getQueryData(["loaded", "user-1", "list"]),
	).toBeUndefined();

	// Another failure, now of the session read itself, must not bring the last user back.
	request.mockImplementation(async () => new Response("", { status: 503 }));
	await returnToTab();
	expect(container.querySelector("input")).toBeNull();
	expect(container.textContent).toContain("Unable to check your session.");

	request.mockImplementation(async () => session("user-2"));
	allowed = async () => true;
	await returnToTab();
	expect(container.querySelector("label")?.textContent).toBe("user-2");
});
