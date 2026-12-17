import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { afterEach, expect, it, vi } from "vitest";

const valid = {
	DATABASE_URL: "/tmp/toolstile-test-pglite",
	BETTER_AUTH_URL: "http://127.0.0.1:4310",
	BETTER_AUTH_SECRET: "a1".repeat(32),
	ENCRYPTION_KEY: "b2".repeat(32),
};
async function load(values: Record<string, string>) {
	for (const [k, v] of Object.entries(values)) vi.stubEnv(k, v);
	vi.resetModules();
	return import("../apps/web/src/server/env");
}
afterEach(() => vi.unstubAllEnvs());

it("accepts generated values, rejects placeholders without echoing, and gates TOOLSTILE_STDIO to local mode", async () => {
	await expect(load(valid)).resolves.toMatchObject({
		env: { BETTER_AUTH_URL: "http://127.0.0.1:4310", localCommands: false },
	});
	for (const file of ["apps/web/.env.example", ".env.example"]) {
		const ex = parseEnv(readFileSync(file, "utf8"));
		const err = await load({
			...valid,
			DATABASE_URL: String(ex.DATABASE_URL),
			BETTER_AUTH_URL: String(ex.BETTER_AUTH_URL),
			BETTER_AUTH_SECRET: String(ex.BETTER_AUTH_SECRET),
			ENCRYPTION_KEY: String(ex.ENCRYPTION_KEY),
		}).then(
			() => undefined,
			(r: Error) => r,
		);
		expect(err?.message).toContain("Invalid server configuration");
		expect(err?.message).not.toContain(String(ex.BETTER_AUTH_SECRET));
	}
	await expect(
		load({ ...valid, TOOLSTILE_STDIO: " On " }),
	).resolves.toMatchObject({ env: { localCommands: true } });
	await expect(load({ ...valid, TOOLSTILE_STDIO: "yes" })).rejects.toThrow(
		"TOOLSTILE_STDIO must be on or off",
	);
	const pg = {
		...valid,
		DATABASE_URL: "postgresql://toolstile@127.0.0.1/toolstile",
	};
	await expect(load({ ...pg, TOOLSTILE_STDIO: "on" })).rejects.toThrow(
		"TOOLSTILE_STDIO=on is supported only in local mode",
	);
	await expect(load({ ...pg, TOOLSTILE_STDIO: "off" })).resolves.toMatchObject({
		env: { localCommands: false },
	});
});
