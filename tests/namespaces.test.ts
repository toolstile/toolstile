import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	allocateNamespaces,
	migrateDatabaseWithLock,
	namespaceBase,
	nextNamespace,
	openDatabase,
} from "../packages/database/src/index";
import {
	alias,
	emptyRules,
	exposedName,
	type Upstream,
} from "../packages/gateway/src/index";
import { connectGatewayClient, gatewayRuntime, mockMcpFetch } from "./helpers";

const cleanup: (() => unknown)[] = [];
afterAll(async () => {
	for (const step of cleanup.reverse()) await step();
});

describe("namespaces", () => {
	it("derives readable bases, numbers duplicates and falls back to legacy alias when missing or >128 chars", () => {
		for (const [label, expected] of [
			["Linear", "linear"],
			["Google Drive (work)", "google_drive_work"],
			["Café__Menu", "cafe_menu"],
			["42 Things", "things"],
			["日本", "server"],
		])
			expect(namespaceBase(label)).toBe(expected);
		expect(namespaceBase("a".repeat(40))).toHaveLength(20);
		expect(nextNamespace("Linear", new Set(["linear"]))).toBe("linear2");
		expect(nextNamespace("S3", new Set(["s3"]))).toBe("s3_2");

		expect(exposedName({ id: "a" }, "read")).toBe(alias("a", "read"));
		expect(exposedName({ id: "a", namespace: "linear" }, "read")).toBe(
			"linear__read",
		);
		expect(
			exposedName({ id: "a", namespace: "linear" }, "t".repeat(120)),
		).toHaveLength(128);
		expect(exposedName({ id: "a", namespace: "linear" }, "t".repeat(121))).toBe(
			alias("a", "t".repeat(121)),
		);
	});

	it(
		"allocates stable, scoped, retired and concurrent namespaces in PGlite",
		{ timeout: 30_000 },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "toolstile-namespaces-"));
			cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
			const { pool } = openDatabase(join(dir, "pglite"));
			cleanup.push(() => pool.end());
			await migrateDatabaseWithLock(pool, {
				migrationsFolder: resolve(
					import.meta.dirname,
					"../apps/web/postgres-migrations",
				),
			});

			const first = await allocateNamespaces(pool, "owner", [
				{ id: "one", label: "Linear" },
				{ id: "two", label: "Linear" },
			]);
			expect([...first]).toEqual([
				["one", "linear"],
				["two", "linear2"],
			]);
			expect(
				(
					await allocateNamespaces(pool, "other", [
						{ id: "x", label: "Linear" },
					])
				).get("x"),
			).toBe("linear");
			expect(
				(
					await allocateNamespaces(pool, "owner", [
						{ id: "two", label: "Jira" },
					])
				).get("two"),
			).toBe("linear2");
			expect(
				(
					await allocateNamespaces(pool, "owner", [
						{ id: "two", label: "Linear" },
						{ id: "three", label: "Linear" },
					])
				).get("three"),
			).toBe("linear3");

			const concurrent = await Promise.all(
				["a", "b", "c", "d"].map((id) =>
					allocateNamespaces(pool, "c-owner", [{ id, label: "Linear" }]),
				),
			);
			expect(new Set(concurrent.map((r, i) => r.get("abcd"[i]))).size).toBe(4);
		},
	);

	it("lists and routes namespace__tool & legacy names and blocks denied tools", async () => {
		const rules = {
			...emptyRules(),
			full: true,
			block: { tools: ["delete_issue"], resources: [], prompts: [] },
		};
		const mk = (id: string, namespace: string): Upstream => ({
			id,
			namespace,
			label: "Linear",
			url: `http://${id}/mcp`,
			transport: "http",
			headers: {},
			rules: [rules],
		});
		const byHost = (account: string) =>
			mockMcpFetch(
				(s) => {
					s.setRequestHandler("tools/list", async () => ({
						tools: [
							{
								name: "get_issue",
								description: "Get",
								inputSchema: {
									type: "object",
									properties: { id: { type: "string" } },
								},
							},
							{ name: "delete_issue", inputSchema: { type: "object" } },
						],
					}));
					s.setRequestHandler("tools/call", async (r) => ({
						content: [{ type: "text", text: `${account}:${r.params.name}` }],
					}));
					s.setRequestHandler("prompts/list", async () => ({
						prompts: [{ name: "triage" }],
					}));
					s.setRequestHandler("prompts/get", async () => ({
						messages: [
							{ role: "user", content: { type: "text", text: account } },
						],
					}));
				},
				{ capabilities: { tools: {}, prompts: {} } },
			);

		const client = await connectGatewayClient(
			gatewayRuntime(
				(i, init) =>
					byHost(new URL(i instanceof Request ? i.url : String(i)).hostname)(
						i,
						init,
					),
				{
					connections: async () => [
						mk("work", "linear"),
						mk("home", "linear2"),
					],
				},
			),
		);
		try {
			expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
				"linear__get_issue",
				"linear2__get_issue",
			]);
			for (const [name, text] of [
				["linear__get_issue", "work:get_issue"],
				["linear2__get_issue", "home:get_issue"],
				[alias("home", "get_issue"), "home:get_issue"],
			])
				expect(
					(await client.callTool({ name, arguments: {} })).content,
				).toEqual([{ type: "text", text }]);
			for (const name of [
				"linear__delete_issue",
				alias("work", "delete_issue"),
				"linear3__get_issue",
				"linear__",
			])
				await expect(
					client.callTool({ name, arguments: {} }),
				).rejects.toThrow();
			expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual([
				"linear__triage",
				"linear2__triage",
			]);
			expect(
				(await client.getPrompt({ name: "linear2__triage" })).messages[0]
					.content,
			).toEqual({ type: "text", text: "home" });
		} finally {
			await client.close();
		}
	});
});
