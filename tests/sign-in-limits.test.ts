import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	signInSource,
	withClientAddress,
} from "../apps/web/src/server/client-address";
import { signInAttempts } from "../packages/auth/src/attempts";
import { createAuth } from "../packages/auth/src/index";
import { authSchema } from "../packages/database/src/schema";
import { createAccountTestDatabase } from "./account-database";

const origin = "http://localhost:4310";
const request = (peer: string | undefined, forwarded?: string) =>
	Object.assign(
		new Request(`${origin}/api/auth/sign-in/email`, {
			method: "POST",
			headers: forwarded ? { "X-Forwarded-For": forwarded } : {},
			body: "{}",
		}),
		{ ip: peer },
	);
const source = (peer: string | undefined, forwarded?: string) =>
	signInSource(withClientAddress(request(peer, forwarded)).headers);

const times = <T>(count: number, make: (index: number) => T) =>
	Array.from({ length: count }, (_, index) => make(index));

describe("where a sign-in comes from", () => {
	it("trusts only the nearest proxy's entry and never a client's own peer header", async () => {
		expect(source("192.0.2.1")).toEqual({
			peer: "192.0.2.1",
			client: "192.0.2.1",
		});
		expect(source("127.0.0.1", "198.51.100.9, 192.0.2.7")).toEqual({
			peer: "127.0.0.1",
			client: "192.0.2.7",
		});
		expect(source("127.0.0.1", "not an address").client).toBe("127.0.0.1");
		expect(source(undefined).client).toBe("");
		const claimed = request("127.0.0.1");
		claimed.headers.set("x-toolstile-peer", "192.0.2.66");
		const forwarded = withClientAddress(claimed);
		expect(signInSource(forwarded.headers).peer).toBe("127.0.0.1");
		expect(await forwarded.text()).toBe("{}");
	});
});

describe("password attempt limits", () => {
	const allowed = (
		take: ReturnType<typeof signInAttempts>,
		tries: { peer: string; client: string; email: string }[],
	) =>
		tries.filter(({ email, ...from }) => {
			try {
				take(from, email);
				return true;
			} catch {
				return false;
			}
		}).length;

	it("limits one account without affecting others behind the same address", () => {
		const take = signInAttempts();
		const proxy = { peer: "127.0.0.1", client: "127.0.0.1" };
		expect(
			allowed(
				take,
				times(10, (n) => ({
					...proxy,
					email: n % 2 ? "Owner@example.com " : "owner@example.com",
				})),
			),
		).toBe(3);
		expect(
			allowed(
				take,
				times(50, (n) => ({ ...proxy, email: `person-${n}@example.com` })),
			),
		).toBe(50);
	});

	it("bounds attempts that claim a new address each time", () => {
		const claims = times(200, (n) => ({
			peer: "127.0.0.1",
			client: `203.0.113.${n}`,
			email: "owner@example.com",
		}));
		expect(allowed(signInAttempts(), claims)).toBe(30);
		// Addresses in one IPv6 network belong to one client.
		const network = times(200, (n) => {
			const address = `2001:db8:1:2::${n.toString(16)}`;
			return { peer: address, client: address, email: "owner@example.com" };
		});
		expect(allowed(signInAttempts(), network)).toBe(3);
	});

	it("keeps an account's count through a flood of other accounts and addresses", () => {
		const take = signInAttempts();
		const guess = (n: number) => ({
			peer: "127.0.0.1",
			client: `203.0.113.${n}`,
			email: "owner@example.com",
		});
		expect(allowed(take, times(40, guess))).toBe(30);
		allowed(
			take,
			times(20_000, (n) => ({
				peer: "127.0.0.1",
				client: `198.51.${n >> 8}.${n & 255}`,
				email: `not an email ${n}`,
			})),
		);
		expect(
			allowed(
				take,
				times(40, (n) => guess(100 + n)),
			),
		).toBe(0);
		// The flood takes up shared slots, but not enough to keep other people out.
		const others = times(50, (n) => ({
			peer: "127.0.0.1",
			client: "192.0.2.1",
			email: `person-${n}@example.com`,
		}));
		expect(allowed(take, others)).toBeGreaterThan(40);
	});

	it("leaves an account's owner able to sign in while one other client is limited", () => {
		const take = signInAttempts();
		const from = (client: string) => ({
			peer: "127.0.0.1",
			client,
			email: "owner@example.com",
		});
		allowed(
			take,
			times(500, () => from("203.0.113.5")),
		);
		expect(allowed(take, [from("192.0.2.1")])).toBe(1);
	});
});

describe("rate limiting without NODE_ENV=production", () => {
	let database: Awaited<ReturnType<typeof createAccountTestDatabase>>;
	beforeAll(async () => {
		database = await createAccountTestDatabase();
	}, 30_000);
	afterAll(async () => {
		await database?.close();
	});

	it("is on for a host that names no sign-in source", async () => {
		expect(process.env.NODE_ENV).not.toBe("production");
		const auth = createAuth({
			database: database.db,
			schema: authSchema,
			baseURL: origin,
			secret: "sign-in-limits-test-secret-".repeat(2),
			canRegister: async () => true,
		});
		const statuses = [];
		for (let n = 0; n < 4; n++)
			statuses.push(
				(
					await auth.handler(
						new Request(`${origin}/api/auth/sign-in/email`, {
							method: "POST",
							headers: {
								origin,
								"Content-Type": "application/json",
								"X-Forwarded-For": "192.0.2.10",
							},
							body: JSON.stringify({
								email: `${randomUUID()}@test.invalid`,
								password: "wrong-password",
							}),
						}),
					)
				).status,
			);
		expect(statuses).toEqual([401, 401, 401, 429]);
	});

	it("lets agents that share one address connect together, within a bound", async () => {
		const auth = createAuth({
			database: database.db,
			schema: authSchema,
			baseURL: origin,
			secret: "sign-in-limits-test-secret-".repeat(2),
			canRegister: async () => true,
			signInSource,
			oauth: {
				resource: `${origin}/mcp`,
				selection: async () => undefined,
				validateAuthorization: async () => {},
			},
		});
		const statuses = await Promise.all(
			times(31, async () => {
				const response = await auth.handler(
					new Request(`${origin}/api/auth/oauth2/register`, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Forwarded-For": "127.0.0.1",
						},
						body: JSON.stringify({
							client_name: "Editor",
							redirect_uris: ["http://127.0.0.1:49150/callback"],
							token_endpoint_auth_method: "none",
							grant_types: ["authorization_code"],
							response_types: ["code"],
						}),
					}),
				);
				return response.status;
			}),
		);
		expect(statuses.filter((status) => status === 201)).toHaveLength(30);
		expect(statuses.filter((status) => status === 429)).toHaveLength(1);
	});
});
