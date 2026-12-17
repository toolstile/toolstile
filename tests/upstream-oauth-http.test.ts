import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { secretBox } from "../packages/auth/src/index";
import { defined } from "./assertions";
import { apiClient, signUpInvited, startOAuthHttpFixture } from "./helpers";

describe.skipIf(!process.env.TEST_BASE_URL)(
	"upstream OAuth browser callback and MCP forwarding",
	() => {
		const base = process.env.TEST_BASE_URL ?? "";
		let runtime: typeof import("../apps/web/src/server/runtime"),
			fixture: Awaited<ReturnType<typeof startOAuthHttpFixture>>,
			cookie = "";
		const api = () => apiClient(base, cookie);

		beforeAll(async () => {
			runtime = await import("../apps/web/src/server/runtime");
			fixture = await startOAuthHttpFixture();
			const signed = await signUpInvited(runtime.pool, base, {
				name: "Upstream OAuth fixture",
			});
			expect(signed.response.status).toBe(200);
			cookie = signed.cookie;
		});
		afterAll(async () => {
			await fixture?.close();
			await runtime?.pool.end();
		});

		it("authenticates, verifies, refreshes and rejects reused callbacks without exposing credentials", async () => {
			const connectionId = (
				await api().addConnection({
					label: "OAuth fixture",
					url: fixture.url,
					transport: "http",
					authentication: "oauth",
					headers: {},
				})
			).id;
			const status = async () =>
				(
					await runtime.pool.query(
						"select status from connections where id=$1",
						[connectionId],
					)
				).rows[0]?.status;
			await expect(api().verify({ id: connectionId })).rejects.toThrow(
				/Sign in/,
			);
			expect(await status()).toBe("authentication required");

			const { url } = await api().startConnectionOAuth({ id: connectionId });
			const provider = await fetch(url, { redirect: "manual" });
			expect(provider.status).toBe(302);
			const callback = defined(provider.headers.get("location"));
			const res = await fetch(callback, {
				headers: { cookie },
				redirect: "manual",
			});
			expect(res.status).toBe(302);
			expect(res.headers.get("location")).toBe(
				`/app/connections?oauth=connected&oauthConnection=${connectionId}`,
			);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect((await api().verify({ id: connectionId })).tools).toContain(
				"read_docs",
			);
			expect(fixture.exchanges()).toBe(1);
			expect(await status()).toBe("authenticated");

			const grant = (
				await runtime.pool.query(
					'select g.id,g."encryptedData" from upstream_oauth_grants g join connection_oauth c on c."grantId"=g.id where c."connectionId"=$1',
					[connectionId],
				)
			).rows[0];
			const box = secretBox(defined(process.env.ENCRYPTION_KEY));
			const data = box.decrypt<Record<string, unknown>>(grant.encryptedData);
			data.expiresAt = Date.now() - 1;
			await runtime.pool.query(
				'update upstream_oauth_grants set "encryptedData"=$2 where id=$1',
				[grant.id, box.encrypt(data)],
			);
			expect((await api().verify({ id: connectionId })).tools).toContain(
				"read_docs",
			);
			expect(fixture.exchanges()).toBe(2);

			expect(
				(
					await fetch(callback, { headers: { cookie }, redirect: "manual" })
				).headers.get("location"),
			).toBe("/app/connections?oauth=failed");
			expect(fixture.exchanges()).toBe(2);
			const snap = JSON.stringify(await api().snapshot());
			for (const s of ["access_token", "refresh_token", "encryptedData"])
				expect(snap).not.toContain(s);
			await api().removeConnection({ id: connectionId });
			expect(
				(
					await runtime.pool.query(
						"select id from upstream_oauth_grants where id=$1",
						[grant.id],
					)
				).rows,
			).toHaveLength(0);
		});
	},
);
