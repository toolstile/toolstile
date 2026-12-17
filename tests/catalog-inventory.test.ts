import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	applyInventories,
	discoverAll,
	discoverInventory,
	discoveryPlan,
	discoveryTokenVariable,
	readCatalogFile,
	writeCatalogFile,
} from "../apps/web/scripts/catalog-sync";
import {
	type CatalogEntry,
	type ConnectorInventory,
	catalogEntry,
} from "../packages/api/src/connectors";
import { startFixture } from "./helpers";

const def = (slug: string, patch: Partial<CatalogEntry> = {}): CatalogEntry =>
	catalogEntry.parse({
		slug,
		featured: false,
		listed: true,
		name: `Example ${slug}`,
		publisher: "Example",
		description: "Synthetic.",
		categories: ["development"],
		keywords: [],
		capabilities: [],
		documentation: "https://docs.example.test/",
		endpoint: `https://${slug}.example.test/mcp`,
		authMethods: ["none"],
		requirements: "",
		fields: [],
		...patch,
	});
const inv = (observedAt: string, tool = "search"): ConnectorInventory => ({
	observedAt,
	source: "discovery",
	tools: [{ name: tool, description: "Find" }],
	resources: [],
	prompts: [],
});

describe("discovery into the bundled v1 snapshot", () => {
	let fixture: Awaited<ReturnType<typeof startFixture>>;
	beforeAll(async () => {
		fixture = await startFixture();
	});
	afterAll(async () => {
		await fixture?.close();
	});

	it("discovers inventory without calling tools, isolates failures, plans tokens and writes validated snapshots", async () => {
		const res = await discoverInventory(
			{ ...def("fixture"), endpoint: fixture.url },
			{},
			{
				validateDestination: async () => {},
				now: () => new Date("2026-01-02T03:04:05.000Z"),
			},
		);
		expect(res).toEqual({
			observedAt: "2026-01-02T03:04:05.000Z",
			source: "discovery",
			tools: ["read_docs", "write_note", "delete_note"].map((name) => ({
				name,
				description: `Local fixture: ${name}`,
			})),
			resources: [{ uri: "test://readme", name: "Fixture readme" }],
			prompts: [{ name: "review", description: "A local fixture prompt" }],
		});
		expect(fixture.calls()).toBe(0);

		const all = await discoverAll(
			[
				{ entry: { ...def("good"), endpoint: fixture.url }, headers: {} },
				{
					entry: { ...def("down"), endpoint: "http://127.0.0.1:9/mcp" },
					headers: {},
				},
			],
			{ validateDestination: async () => {}, timeoutMs: 5_000 },
		);
		expect(all.map((r) => [r.id, "inventory" in r])).toEqual([
			["down", false],
			["good", true],
		]);

		const open = def("open"),
			keyed = def("keyed-app", { authMethods: ["bearer", "oauth"] }),
			cfg = def("cfg", {
				fields: [
					{ name: "r", label: "R", help: "", kind: "text", required: true },
				],
			});
		expect(discoveryTokenVariable("keyed-app")).toBe(
			"CATALOG_DISCOVER_TOKEN_KEYED_APP",
		);
		expect(discoveryPlan(open, {})).toEqual({ entry: open, headers: {} });
		expect(discoveryPlan(keyed, {})).toMatchObject({ skip: "needs sign-in" });
		expect(
			discoveryPlan(keyed, { CATALOG_DISCOVER_TOKEN_KEYED_APP: "syn" }),
		).toEqual({ entry: keyed, headers: { Authorization: "Bearer syn" } });
		expect(discoveryPlan(cfg, {})).toMatchObject({
			skip: "needs configuration",
		});

		const dir = await mkdtemp(join(tmpdir(), "catalog-"));
		try {
			const file = pathToFileURL(join(dir, "v1.json"));
			const a = {
					...def("alpha"),
					toolSnapshot: inv("2026-01-01T00:00:00.000Z", "old"),
				},
				b = def("beta");
			await writeCatalogFile(
				{
					version: 1,
					generatedAt: "2026-01-01T00:00:00.000Z",
					entries: [a, b],
				},
				file,
			);
			const { raw, entries } = await readCatalogFile(file);
			expect(entries.map((e) => e.slug)).toEqual(["alpha", "beta"]);
			await writeCatalogFile(
				applyInventories(
					raw,
					new Map([["alpha", inv("2026-02-01T00:00:00.000Z", "new")]]),
				),
				file,
			);
			const written = JSON.parse(await readFile(file, "utf8"));
			expect(written.entries[0].toolSnapshot.tools[0].name).toBe("new");
			const before = await readFile(file, "utf8");
			await expect(
				writeCatalogFile(
					{
						...written,
						entries: [
							{ ...written.entries[0], registeredClient: { env: "X" } },
						],
					},
					file,
				),
			).rejects.toThrow();
			expect(await readFile(file, "utf8")).toBe(before);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
