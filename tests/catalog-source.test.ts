import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeCatalogSnapshot } from "../apps/web/scripts/catalog-v1";
import bundledCatalog from "../packages/api/catalog/v1.json" with { type: "json" };
import { bundledCatalogSnapshot } from "../packages/api/src/catalog-snapshot";
import {
	type CatalogFetchPolicy,
	type CatalogSnapshot,
	catalogLogoLocation,
	catalogLogoUrl,
	catalogSettings,
	catalogSourceFor,
	createCatalogFetchPolicy,
	createCatalogSource,
	matchCatalogEntry,
	parseCatalog,
	pullCatalog,
} from "../packages/api/src/catalog-source";
import { connectorLogoResponse } from "../packages/api/src/connector-logos";
import { connectionLogos } from "../packages/api/src/connector-server";
import { DestinationError } from "../packages/gateway/src/network";
import publishedCatalog from "./fixtures/published-catalog-v1.json" with { type: "json" };
import { defined } from "./helpers";
import { recordPinnedConnections, runsOnBun } from "./pinned-connections";

const catalogUrl = "https://catalog.example.test/catalog/v1.json";
const svg =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8z"/></svg>';
const otherSvg = svg.replace("h8v8", "h4v4");
const sha = (body: string | Uint8Array) =>
	createHash("sha256").update(body).digest("hex");
const entry = (slug: string, overrides: Record<string, unknown> = {}) => ({
	slug,
	name: `Entry ${slug}`,
	publisher: "Example",
	description: "An example server.",
	categories: ["development"],
	keywords: ["example"],
	capabilities: [],
	documentation: "https://example.test/docs",
	endpoint: `https://${slug}.example.test/mcp`,
	authMethods: ["none"],
	requirements: "",
	listed: true,
	...overrides,
});
const doc = (entries: unknown[], generatedAt = "2026-10-01T00:00:00Z") => ({
	version: 1,
	generatedAt,
	entries,
});
const snap = (
	entries: unknown[],
	files: Record<string, string> = {},
): (() => CatalogSnapshot) => {
	const s: CatalogSnapshot = {
		catalog: doc(entries, "2026-01-01T00:00:00Z"),
		logo: (hash) =>
			files[hash] === undefined ? undefined : Buffer.from(files[hash]),
	};
	return () => s;
};
const emptySnap = snap([entry("bundled")]);
type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
const stubPolicy = (handler: Handler) => {
	const calls: { url: string; headers: Headers }[] = [];
	const policy: CatalogFetchPolicy = {
		fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
			calls.push({ url: String(input), headers: new Headers(init.headers) });
			return handler(String(input), init);
		}) as typeof fetch,
	};
	return { policy, calls };
};
const json = (body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { "Content-Type": "application/json", ...headers },
	});
const sources: { stop(): void }[] = [];
const source = (
	options: Partial<Parameters<typeof createCatalogSource>[0]>,
) => {
	const created = createCatalogSource({
		url: catalogUrl,
		enabled: true,
		snapshot: emptySnap,
		fetchPolicy: stubPolicy(() => json(doc([]))).policy,
		...options,
	});
	sources.push(created);
	return created;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const slugs = (v: { entries: { slug: string }[] }) =>
	v.entries.map((i) => i.slug);

afterEach(() => {
	for (const s of sources.splice(0)) s.stop();
	vi.restoreAllMocks();
});

describe("v1 catalog schema", () => {
	it("parses published bytes, drops invalid/unlisted entries, validates fields and reads settings", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const pub = parseCatalog(publishedCatalog);
		expect(pub?.dropped).toBe(0);
		expect(pub?.entries.every((i) => i.listed)).toBe(true);
		expect(pub?.entries[1].toolSnapshot).toBeUndefined();

		const parsed = parseCatalog(
			doc([
				entry("kept", {
					futureField: { nested: true },
					fields: [
						{ name: "project_ref", label: "Ref", help: "", kind: "identifier" },
						{ name: "read_only", label: "RO", help: "", kind: "boolean" },
					],
				}),
				entry("op", { registeredClient: { env: "GITHUB_MCP" } }),
				entry("regex", {
					fields: [
						{
							name: "p",
							label: "P",
							help: "",
							kind: "text",
							pattern: "(a+)+$",
						},
					],
				}),
				entry("Bad Slug"),
				entry("plain-http", { endpoint: "http://plain.example.test/mcp" }),
				entry("bad-kind", {
					fields: [{ name: "x", label: "X", help: "", kind: "regex" }],
				}),
				entry("hidden", { listed: false }),
				entry("kept", { name: "Dup" }),
				"not an object",
			]),
		);
		expect(slugs(defined(parsed))).toEqual(["kept"]);
		expect(parsed?.entries[0]).not.toHaveProperty("futureField");
		expect(parsed?.entries[0].fields?.map((f) => f.kind)).toEqual([
			"identifier",
			"boolean",
		]);
		expect(parsed?.dropped).toBe(7);
		expect(parseCatalog({ version: 2, entries: [] })).toBeUndefined();
		expect(catalogSettings({})).toEqual({
			url: "https://www.toolstile.com/catalog/v1.json",
			enabled: true,
		});
		expect(
			catalogSettings({
				TOOLSTILE_CATALOG_URL: catalogUrl,
				TOOLSTILE_CATALOG_FETCH: "off",
			}),
		).toEqual({ url: catalogUrl, enabled: false });
	});
});

describe("catalog source", () => {
	it("caches ETag/304, deduplicates TTL refreshes, falls back to snapshot on timeout/failure/disabled", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		let mode: "ok" | "fail" | "304" = "ok";
		const { policy, calls } = stubPolicy(() =>
			mode === "fail"
				? new Response("down", { status: 503 })
				: mode === "304"
					? new Response(null, { status: 304 })
					: json(doc([entry("remote")]), { ETag: '"v1"' }),
		);
		const cat = source({ fetchPolicy: policy, ttlMs: 60_000 });
		expect(slugs(await cat.read())).toEqual(["remote"]);
		expect(calls[0].headers.get("user-agent")).toMatch(/^Toolstile\/\d/);
		mode = "fail";
		await cat.refresh();
		expect(slugs(await cat.read())).toEqual(["remote"]);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 503"));
		mode = "304";
		await cat.refresh();
		expect(calls.at(-1)?.headers.get("if-none-match")).toBe('"v1"');
		const before = calls.length;
		await cat.read();
		expect(calls.length).toBe(before);

		// Single-flight refresh & cold-start timeout fallback
		let release: (() => void) | undefined;
		let gen = 0;
		const sf = stubPolicy(async () => {
			gen++;
			if (gen === 2)
				await new Promise<void>((r) => {
					release = r;
				});
			return json(doc([entry(`gen-${gen}`)]));
		});
		const timed = source({ fetchPolicy: sf.policy, ttlMs: 40 });
		expect(slugs(await timed.read())).toEqual(["gen-1"]);
		await sleep(50);
		expect(
			(await Promise.all([timed.read(), timed.read()])).map(slugs),
		).toEqual([["gen-1"], ["gen-1"]]);
		expect(sf.calls.length).toBe(2);
		release?.();
		await timed.refresh();
		expect(slugs(await timed.read())).toEqual(["gen-2"]);
		timed.stop();

		const stalled = source({
			fetchPolicy: stubPolicy(
				(_u, init) =>
					new Promise<Response>((_, rej) =>
						init.signal?.addEventListener("abort", () =>
							rej(init.signal?.reason),
						),
					),
			).policy,
			budgetMs: 60,
		});
		expect((await stalled.read()).origin).toBe("snapshot");
		await stalled.refresh();

		const off = stubPolicy(() => json(doc([])));
		const disabled = source({
			fetchPolicy: off.policy,
			enabled: false,
			snapshot: snap(
				[entry("b", { logo: { sha256: sha(svg), type: "svg" } })],
				{ [sha(svg)]: svg },
			),
		});
		expect((await disabled.read()).origin).toBe("snapshot");
		expect(
			await disabled.logoFile("b", sha(svg).slice(0, 16), "svg"),
		).toBeDefined();
		expect(off.calls).toEqual([]);

		// Process cache
		const opts = {
			url: catalogUrl,
			enabled: false,
			snapshot: emptySnap,
			fetchPolicy: off.policy,
		};
		expect(catalogSourceFor(opts)).toBe(catalogSourceFor({ ...opts }));
		expect(catalogSourceFor({ ...opts, url: `${catalogUrl}?b` })).not.toBe(
			catalogSourceFor(opts),
		);
	});

	it("rejects redirects, oversized/slow/invalid bodies, private IPs and DNS rebinding", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const badHandlers: Handler[] = [
			() => new Response(null, { status: 302, headers: { Location: "/" } }),
			() => new Response("x".repeat(1024 * 1024 + 1), { status: 200 }),
			() =>
				new Response(
					new ReadableStream({
						start(c) {
							c.enqueue(new TextEncoder().encode('{"version":1,'));
						},
					}),
					{ status: 200 },
				),
			() => json({ version: 1, generatedAt: "x", entries: [] }),
		];
		for (const [i, h] of badHandlers.entries()) {
			const c = source({ fetchPolicy: stubPolicy(h).policy, budgetMs: 120 });
			expect((await c.read()).origin).toBe("snapshot");
			await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(i + 1));
		}

		await expect(
			createCatalogFetchPolicy({
				resolve: async () => [{ address: "127.0.0.1", family: 4 }],
			}).fetch(catalogUrl),
		).rejects.toThrow(DestinationError);
		await expect(
			createCatalogFetchPolicy().fetch("https://127.0.0.1/v1.json"),
		).rejects.toThrow(DestinationError);
		await expect(
			createCatalogFetchPolicy({
				resolve: async () => [{ address: "1.1.1.1", family: 4 }],
			}).fetch("http://catalog.example.test/v1.json"),
		).rejects.toThrow(DestinationError);

		let lookups = 0;
		const rebinding = createCatalogFetchPolicy({
			resolve: async () => [
				{ address: lookups++ === 0 ? "1.1.1.1" : "10.0.0.7", family: 4 },
			],
		});
		const rebind = () =>
			rebinding.fetch("https://rebind.example.test/catalog/v1.json").then(
				() => undefined,
				(r: unknown) => r,
			);
		if (runsOnBun) {
			const pinned = recordPinnedConnections();
			try {
				await rebind();
			} finally {
				pinned.restore();
			}
			expect(lookups).toBe(1);
			expect(pinned.connections[0]).toMatchObject({
				url: "https://1.1.1.1/catalog/v1.json",
				host: "rebind.example.test",
			});
		} else {
			expect(((await rebind()) as Error).cause).toBeInstanceOf(
				DestinationError,
			);
			expect(lookups).toBe(2);
		}
	});

	it("validates logos by sha/content, serves immutable logo routes, matches display logos and validates bundled snapshot", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const scripted = svg.replace("<path", "<script>alert(1)</script><path");
		const notPng = "<svg>not a png</svg>";
		const served: Record<string, string> = {
			[`${sha(svg)}.svg`]: svg,
			[`${sha(otherSvg)}.svg`]: svg,
			[`${sha(scripted)}.svg`]: scripted,
			[`${sha(notPng)}.png`]: notPng,
		};
		const { policy } = stubPolicy((url) =>
			url === catalogUrl
				? json(
						doc([
							entry("good", { logo: { sha256: sha(svg), type: "svg" } }),
							entry("mismatch", {
								logo: { sha256: sha(otherSvg), type: "svg" },
							}),
							entry("scripted", {
								logo: { sha256: sha(scripted), type: "svg" },
							}),
							entry("wrong-type", {
								logo: { sha256: sha(notPng), type: "png" },
							}),
						]),
					)
				: new Response(served[url.split("/").pop() ?? ""] ?? "missing", {
						status: served[url.split("/").pop() ?? ""] ? 200 : 404,
					}),
		);
		const cat = source({ fetchPolicy: policy });
		const view = await cat.read();
		expect(
			Object.fromEntries(view.entries.map((i) => [i.slug, catalogLogoUrl(i)])),
		).toEqual({
			good: `/connector-logos/good-${sha(svg).slice(0, 16)}.svg`,
			mismatch: null,
			scripted: null,
			"wrong-type": null,
		});
		expect(
			catalogLogoLocation("https://catalog.example.test/v1.json?x=1", {
				sha256: sha(svg),
				type: "svg",
			}),
		).toBe(`https://catalog.example.test/v1/logos/${sha(svg)}.svg`);

		const logoPath = defined(catalogLogoUrl(view.entries[0]));
		const res = await connectorLogoResponse(
			cat,
			new Request(`https://toolstile.test${logoPath}`),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/svg+xml");
		expect(res.headers.get("cache-control")).toBe(
			"public, max-age=31536000, immutable",
		);
		expect(res.headers.get("content-security-policy")).toContain("sandbox");
		expect(
			(
				await connectorLogoResponse(
					cat,
					new Request("https://toolstile.test/connector-logos/../etc"),
				)
			).status,
		).toBe(404);

		// Display matching & connectionLogos
		const entries = [
			entry("shared-a", { endpoint: "https://shared.example.test/a" }),
			entry("shared-b", { endpoint: "https://shared.example.test/b/" }),
		];
		expect(
			matchCatalogEntry(entries, "https://shared.example.test/b")?.slug,
		).toBe("shared-b");
		const logos = await connectionLogos(cat, [
			{ url: "https://good.example.test/mcp/?x=1" },
			{ url: "https://unknown.example.test/mcp" },
		]);
		expect(logos.map((l) => l.logoUrl)).toEqual([logoPath, null]);

		// Bundled snapshot, legacy logo hashes, raster logo, writeCatalogSnapshot & pullCatalog
		const bundled = parseCatalog(bundledCatalog);
		expect(bundled?.dropped).toBe(0);
		expect(bundled?.entries.length).toBe(bundledCatalog.entries.length);
		expect(
			bundledCatalog.entries.some((i) => ["figma", "ahrefs"].includes(i.slug)),
		).toBe(false);
		expect(JSON.stringify(bundledCatalog)).not.toContain("registeredClient");
		const bundledSrc = source({
			enabled: false,
			snapshot: () => bundledCatalogSnapshot,
		});
		const png = defined(
			(await bundledSrc.read()).entries.find((i) => i.logo?.type === "png"),
		);
		const pngRes = await connectorLogoResponse(
			bundledSrc,
			new Request(`https://toolstile.test${catalogLogoUrl(png)}`),
		);
		expect(pngRes.headers.get("content-type")).toBe("image/png");
		expect(pngRes.headers.has("content-security-policy")).toBe(false);
		const body = defined(
			await bundledCatalogSnapshot.logo(defined(png.logo).sha256, "png"),
		);
		const legacyHash = sha(
			`data:image/png;base64,${Buffer.from(body).toString("base64")}`,
		).slice(0, 16);
		expect(
			(
				await connectorLogoResponse(
					bundledSrc,
					new Request(
						`https://toolstile.test/connector-logos/${png.slug}-${legacyHash}.png`,
						{ method: "HEAD" },
					),
				)
			).status,
		).toBe(200);

		await expect(
			writeCatalogSnapshot(
				{
					version: 1,
					generatedAt: bundledCatalog.generatedAt,
					entries: [{ ...png, slug: "Bad" }],
				},
				new Map(),
				new URL("file:///nonexistent/"),
			),
		).rejects.toThrow("does not validate");
		await expect(
			pullCatalog({
				url: "https://catalog.example.test:8443/v1.json",
				fetchPolicy: stubPolicy(() => json(doc([]))).policy,
			}),
		).rejects.toThrow("port 443");
	});
});
