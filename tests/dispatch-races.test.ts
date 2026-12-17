import { describe, expect, it, vi } from "vitest";
import {
	emptyRules,
	openUpstream,
	type Runtime,
	type Upstream,
} from "../packages/gateway/src/index";
import { startFixture, subscriptionFixture } from "./helpers";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("ordinary dispatch identity binding", () => {
	it.each([
		["initial check", "selected account"],
		["initial check", "rules"],
		["operation admission", "credential revision"],
		["operation admission", "rules"],
	] as const)(
		"fails closed after %s changes while %s is pending",
		async (point, change) => {
			const fixture = await subscriptionFixture(),
				rules = { ...emptyRules(), full: true };
			let current: Upstream = {
				id: "a",
				identityKey: "acc1:rev1",
				label: "Fixture",
				url: fixture.url,
				transport: "http",
				headers: { Authorization: "Bearer f1" },
				rules: [rules],
			};
			const captured = current,
				entered = deferred(),
				release = deferred();
			const outcomes: string[] = [],
				sent: string[] = [];
			const runtime: Runtime = {
				connections: async () => [current],
				check: async () => {
					if (point === "initial check") {
						entered.resolve();
						await release.promise;
					}
				},
				admit: async (op) => {
					if (point === "operation admission" && op.method === "tools/call") {
						entered.resolve();
						await release.promise;
					}
				},
				record: async (_o, out) => {
					outcomes.push(out);
				},
				validateDestination: async () => {},
				fetch: async (i, init) => {
					sent.push(JSON.parse(String(init?.body ?? "{}")).method ?? "GET");
					return fetch(i, init);
				},
			};
			const opening = openUpstream(
				runtime,
				captured,
				"tools/call",
				"echo",
				"tools",
			);
			let client: Awaited<typeof opening> | undefined;
			try {
				const pending =
					point === "initial check"
						? opening
						: (async () => {
								client = await opening;
								return client.callTool({
									name: "echo",
									arguments: { text: "no" },
								});
							})();
				await entered.promise;
				if (change === "selected account")
					current = {
						...current,
						identityKey: "acc2:rev1",
						headers: { Authorization: "Bearer f2" },
					};
				else if (change === "credential revision")
					current = { ...current, identityKey: "acc1:rev2" };
				else rules.block.tools.push("echo");
				release.resolve();
				await expect(pending).rejects.toThrow(
					/Upstream authorization changed|Connection closed/,
				);
				expect(sent).not.toContain("tools/call");
				if (point === "initial check") expect(sent).toEqual([]);
				else await vi.waitFor(() => expect(outcomes.at(-1)).toBe("denied"));
			} finally {
				release.resolve();
				await client?.close();
				await fixture.close();
			}
		},
	);
});

describe("result authorization without debug capture", () => {
	it.each([
		["disabled", "rules", "tools/call"],
		["disabled", "live check", "resources/read"],
		["not selected", "rules", "prompts/get"],
		["not selected", "live check", "completion/complete"],
	] as const)(
		"withholds %s after %s denial (%s capture)",
		async (captureMode, change, method) => {
			const fixture = await startFixture(),
				rules = { ...emptyRules(), full: true };
			const upstream: Upstream = {
				id: "a",
				label: "Fixture",
				url: fixture.url,
				transport: "http",
				headers: {},
				rules: [rules],
			};
			const entered = deferred(),
				release = deferred();
			let blocked = false;
			const check = vi.fn(async () => {
				if (blocked) throw new Error("Access denied");
			});
			const runtime: Runtime = {
				connections: async () => [upstream],
				check,
				admit: async () => {},
				record: async () => {},
				validateDestination: async () => {},
				...(captureMode === "not selected"
					? { capture: async () => undefined }
					: {}),
				fetch: async (i, init) => {
					const res = await fetch(i, init);
					if (JSON.parse(String(init?.body ?? "{}")).method === method) {
						entered.resolve();
						await release.promise;
					}
					return res;
				},
			};
			const kind =
				method === "tools/call"
					? "tools"
					: method === "resources/read"
						? "resources"
						: "prompts";
			const target =
				kind === "tools"
					? "read_docs"
					: kind === "resources"
						? "test://readme"
						: "review";
			const client = await openUpstream(
				runtime,
				upstream,
				method,
				target,
				kind,
			);
			try {
				const res =
					method === "tools/call"
						? client.callTool({ name: target })
						: method === "resources/read"
							? client.readResource({ uri: target })
							: method === "prompts/get"
								? client.getPrompt({ name: target })
								: client.complete({
										ref: { type: "ref/prompt", name: target },
										argument: { name: "text", value: "f" },
									});
				await entered.promise;
				if (change === "rules") rules.block[kind].push(target);
				else blocked = true;
				release.resolve();
				await expect(res).rejects.toThrow(
					change === "rules"
						? /Upstream authorization changed|Connection closed/
						: "Access denied",
				);
				if (change === "live check")
					expect(check).toHaveBeenLastCalledWith("a", kind, target, {
						inFlight: true,
					});
			} finally {
				release.resolve();
				await client.close();
				await fixture.close();
			}
		},
	);
});
