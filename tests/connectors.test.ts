import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	createConnectorService,
	registeredClientFor,
	upstreamOAuthClients,
} from "../packages/api/src/connector-server";
import {
	applyCatalogFields,
	type CatalogEntry,
	type CatalogField,
	catalogEntry,
	connectorLogoProblem,
	matchCatalogEntry,
	searchConnectors,
} from "../packages/api/src/connectors";
import { connectConnectorInput } from "../packages/api/src/contract";

const svg =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8z"/></svg>';
const synthetic = (patch: Partial<CatalogEntry> = {}): CatalogEntry =>
	catalogEntry.parse({
		slug: "example-tracker",
		featured: false,
		listed: true,
		name: "Example Tracker",
		publisher: "Example",
		description: "Track items.",
		categories: ["development"],
		keywords: ["issue tracking"],
		capabilities: ["Find items"],
		documentation: "https://docs.example.test/mcp",
		endpoint: "https://mcp.example.test/mcp/",
		authMethods: ["bearer", "oauth"],
		requirements: "An Example account.",
		fields: [],
		...patch,
	});
const tracker = synthetic();

describe("catalog entries, logos, search and fields", () => {
	it("validates starters, entries, logos and search filters", () => {
		const starter = {
			id: "read",
			name: "Read",
			description: "Find.",
			allow: ["find"],
			requireApproval: ["save"],
		};
		expect(
			catalogEntry.safeParse({ ...tracker, starters: [starter] }).success,
		).toBe(true);
		expect(
			catalogEntry.safeParse({
				...tracker,
				starters: [{ ...starter, allow: [] }],
			}).success,
		).toBe(false);
		expect(
			catalogEntry.safeParse({ ...tracker, starters: [starter, starter] })
				.success,
		).toBe(false);
		expect(() =>
			synthetic({ endpoint: "https://u:p@example.com/mcp" }),
		).toThrow();
		expect(
			catalogEntry.safeParse({ ...tracker, registeredClient: { env: "X" } })
				.success,
		).toBe(false);
		expect(
			catalogEntry.parse({ ...tracker, icon: "retired" }),
		).not.toHaveProperty("icon");

		for (const ok of [
			svg,
			`<?xml version="1.0"?>\n<svg><use href="#a"/></svg>`,
			"data:image/png;base64,iVBORw0KGgo=",
		])
			expect(connectorLogoProblem(ok)).toBeUndefined();
		for (const bad of [
			"<svg><script>alert(1)</script></svg>",
			'<svg onload="alert(1)"></svg>',
			'<svg><image href="https://evil.test/x.png"/></svg>',
			'<svg><a href="javascript:alert(1)"/></svg>',
			"<svg><foreignObject/></svg>",
			"<div></div>",
			"data:image/svg+xml;base64,PHN2Zy8+",
			`data:image/png;base64,${"A".repeat(70_000)}`,
		])
			expect(connectorLogoProblem(bad)).toBeDefined();

		const notes = synthetic({
			slug: "notes",
			name: "Notes",
			keywords: ["wiki"],
			categories: ["productivity"],
			authMethods: ["oauth"],
		});
		expect(
			searchConnectors([tracker, notes], { query: "EXAMPLE TRACKER" })[0]?.slug,
		).toBe("example-tracker");
		expect(
			searchConnectors([tracker, notes], {
				category: "productivity",
				auth: "oauth",
			}),
		).toEqual([notes]);
		expect(searchConnectors([tracker, notes], { query: "nope" })).toEqual([]);
	});

	it("applies and validates catalog fields and display-matches URLs", () => {
		const fields: CatalogField[] = [
			{
				name: "project_ref",
				label: "Ref",
				help: "",
				required: false,
				kind: "identifier",
			},
			{
				name: "read_only",
				label: "RO",
				help: "",
				required: false,
				kind: "boolean",
			},
			{ name: "note", label: "Note", help: "", required: false, kind: "text" },
		];
		const ep = "https://mcp.example.test/mcp?region=us";
		const url = new URL(
			applyCatalogFields(ep, fields, {
				project_ref: "abc_1",
				read_only: "true",
				note: "a&b=c",
			}),
		);
		expect([...url.searchParams.entries()]).toEqual([
			["region", "us"],
			["project_ref", "abc_1"],
			["read_only", "true"],
			["note", "a&b=c"],
		]);
		for (const bad of ["../../x", "a/b", "a b", "x".repeat(129)])
			expect(() =>
				applyCatalogFields(ep, fields, { project_ref: bad }),
			).toThrow("letters, digits");
		expect(() =>
			applyCatalogFields(ep, fields, { read_only: "yes" }),
		).toThrow();
		expect(() =>
			applyCatalogFields(ep, [{ ...fields[0], required: true }], {}),
		).toThrow("required");
		expect(() =>
			applyCatalogFields(
				`https://mcp.example.test/${"a".repeat(2000)}`,
				fields,
				{ note: "b".repeat(100) },
			),
		).toThrow("2,048 characters");

		const entries = [
			{ slug: "tracker", endpoint: "https://mcp.example.test/MCP/" },
			{ slug: "notes", endpoint: "https://notes.example.test/mcp" },
			{ slug: "notes-v2", endpoint: "https://notes.example.test/v2" },
		];
		expect(
			matchCatalogEntry(entries, "https://MCP.example.test/mcp/?region=us")
				?.slug,
		).toBe("tracker");
		expect(
			matchCatalogEntry(entries, "https://mcp.example.test/other")?.slug,
		).toBe("tracker");
		expect(
			matchCatalogEntry(entries, "https://notes.example.test/other"),
		).toBeUndefined();
		for (const u of [
			"https://mcp.example.test.evil.test/mcp",
			"http://mcp.example.test/mcp",
			"not a url",
		])
			expect(matchCatalogEntry(entries, u)).toBeUndefined();
	});

	it("validates confirmed requests, computes fingerprints, preserves hints and parses operator OAuth clients", async () => {
		const req = {
			requestId: randomUUID(),
			url: "https://mcp.example.test/mcp?project_ref=abc",
			authentication: "headers" as const,
			headers: { Authorization: "Bearer a", "X-Extra": "b" },
			suggestionId: "tracker",
		};
		expect(connectConnectorInput.parse(req)).toMatchObject({ url: req.url });
		for (const extra of [
			{ connectorId: "x" },
			{ authentication: "auto" },
			{ suggestionId: "Not Slug" },
		])
			expect(
				connectConnectorInput.safeParse({ ...req, ...extra }).success,
			).toBe(false);

		const svc = createConnectorService({
			source: {
				read: async () =>
					({
						origin: "snapshot",
						generatedAt: "",
						entries: [
							{ slug: "tracker", endpoint: "https://mcp.example.test/mcp" },
						],
					}) as never,
			},
			key: "k",
			authorize: async () => {},
			preview: async () => {
				throw new Error("unused");
			},
			create: async () => {
				throw new Error("unused");
			},
		});
		const actor = { userId: "u", scopeId: "u" };
		const fp = async (patch: object) =>
			(await svc.prepare(actor, { ...req, ...patch })).request.fingerprint;
		const orig = await fp({});
		expect(
			await fp({
				suggestionId: undefined,
				label: "Renamed",
				headers: { "X-Extra": "b", Authorization: "Bearer a" },
			}),
		).toBe(orig);
		expect(await fp({ headers: { Authorization: "Bearer other" } })).not.toBe(
			orig,
		);
		expect((await svc.prepare(actor, req)).request.suggestionId).toBe(
			"tracker",
		);
		expect(
			(await svc.prepare(actor, { ...req, url: "https://elsewhere.test/mcp" }))
				.request.suggestionId,
		).toBeNull();

		const cfg = JSON.stringify([
			{
				origin: "https://mcp.example.test",
				env: "EXAMPLE_MCP",
				issuer: "https://login.example.test/oauth",
			},
		]);
		expect(
			registeredClientFor("https://mcp.example.test", {
				UPSTREAM_OAUTH_CLIENTS: cfg,
				EXAMPLE_MCP_CLIENT_ID: "c",
				EXAMPLE_MCP_CLIENT_SECRET: "s",
			}),
		).toEqual({
			required: true,
			client: {
				clientId: "c",
				clientSecret: "s",
				issuer: "https://login.example.test/oauth",
			},
		});
		expect(
			registeredClientFor("http://mcp.example.test", {
				UPSTREAM_OAUTH_CLIENTS: cfg,
			}),
		).toBeUndefined();
		expect(upstreamOAuthClients(undefined)[0]?.origin).toBe(
			"https://api.githubcopilot.com",
		);
		expect(() => upstreamOAuthClients("not json")).toThrow(
			"UPSTREAM_OAUTH_CLIENTS",
		);
		// A configured scope replaces the server's full list, with or without client settings.
		const scoped = JSON.stringify([
			{
				origin: "https://mail.example.test",
				env: "MAIL_MCP",
				scope: "mail.read mail.compose",
			},
		]);
		expect(
			registeredClientFor("https://mail.example.test", {
				UPSTREAM_OAUTH_CLIENTS: scoped,
			}),
		).toEqual({ required: true, scope: "mail.read mail.compose" });
		expect(
			registeredClientFor("https://mail.example.test", {
				UPSTREAM_OAUTH_CLIENTS: scoped,
				MAIL_MCP_CLIENT_ID: "c",
				MAIL_MCP_CLIENT_SECRET: "s",
			}),
		).toEqual({
			required: true,
			scope: "mail.read mail.compose",
			client: { clientId: "c", clientSecret: "s" },
		});
		for (const scope of ["", "two  spaces", 'quote"d', " leading"])
			expect(() =>
				upstreamOAuthClients(
					JSON.stringify([
						{ origin: "https://mail.example.test", env: "MAIL_MCP", scope },
					]),
				),
			).toThrow("UPSTREAM_OAUTH_CLIENTS");
	});

	it("fingerprints requests with a key derived for that purpose only", async () => {
		const key = randomBytes(32).toString("hex");
		const svc = createConnectorService({
			source: { read: async () => ({ entries: [] }) as never },
			key,
			authorize: async () => {},
			preview: async () => {
				throw new Error("unused");
			},
			create: async () => {
				throw new Error("unused");
			},
		});
		const input = {
			requestId: randomUUID(),
			url: "https://mcp.example.test/mcp",
			authentication: "headers" as const,
			headers: { Authorization: "Bearer a" },
		};
		const { fingerprint } = (
			await svc.prepare({ userId: "u", scopeId: "u" }, input)
		).request;
		const body = JSON.stringify({
			url: input.url,
			authentication: input.authentication,
			transport: null,
			headers: input.headers,
		});
		const subkey = createHmac("sha256", Buffer.from(key, "hex"))
			.update("toolstile/connector-request/v1")
			.digest();
		expect(fingerprint).toBe(
			createHmac("sha256", subkey).update(body).digest("hex"),
		);
		expect(fingerprint).not.toBe(
			createHmac("sha256", key)
				.update("connector-request:")
				.update(body)
				.digest("hex"),
		);
	});
});
