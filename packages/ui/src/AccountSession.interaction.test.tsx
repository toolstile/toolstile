// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useAccountSession } from "./AccountSession";
import { renderDom, setupDomCleanup } from "./test-helpers";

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
