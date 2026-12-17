import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { openDatabase } from "../packages/database/src/index";

const execute = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "toolstile-local-lifecycle-"));
	dirs.push(root);
	return {
		data: join(root, "instance"),
		backup: join(root, "backup"),
		restored: join(root, "restored"),
	};
}
const cmd = (data: string, ...args: string[]) =>
	execute(process.execPath, ["scripts/local.mjs", ...args, "--data-dir", data]);

test("init, backup and restore retain data/keys/permissions and reject corruption", async () => {
	const { data, backup, restored } = await fixture();
	await cmd(data, "init");
	const key = await readFile(join(data, "instance.json"), "utf8");
	await cmd(data, "init");
	expect(await readFile(join(data, "instance.json"), "utf8")).toBe(key);

	const db = openDatabase(`pglite:${join(data, "pglite")}`);
	try {
		await db.pool.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
			"survives",
			"Local",
			"local@test.invalid",
		]);
	} finally {
		await db.pool.end();
	}

	await cmd(data, "backup", backup);
	await expect(cmd(data, "backup", backup)).rejects.toThrow();
	await cmd(restored, "restore", backup);
	await expect(cmd(restored, "restore", backup)).rejects.toThrow();
	await cmd(restored, "init");
	expect(await readFile(join(restored, "instance.json"), "utf8")).toBe(key);

	const rdb = openDatabase(`pglite:${join(restored, "pglite")}`);
	try {
		expect((await rdb.pool.query('SELECT id FROM "user"')).rows).toEqual([
			{ id: "survives" },
		]);
	} finally {
		await rdb.pool.end();
	}

	for (const d of [data, backup, restored]) {
		expect((await stat(d)).mode & 0o777).toBe(0o700);
		expect((await stat(join(d, "instance.json"))).mode & 0o777).toBe(0o600);
	}

	// Corrupted backup refused without creating target
	const badTarget = `${restored}-bad`;
	const manifest = JSON.parse(
		await readFile(join(backup, "manifest.json"), "utf8"),
	);
	await writeFile(join(backup, "instance.json"), "{}");
	await expect(cmd(badTarget, "restore", backup)).rejects.toThrow();
	await expect(stat(badTarget)).rejects.toThrow();
	manifest.files["instance.json"] = createHash("sha256")
		.update("{}")
		.digest("hex");
	await writeFile(join(backup, "manifest.json"), JSON.stringify(manifest));
	await expect(cmd(badTarget, "restore", backup)).rejects.toThrow();
}, 90_000);

test("respects chosen port and refuses plain HTTP beyond loopback", async () => {
	const { data } = await fixture();
	await cmd(data, "init", "--port", "4500");
	const cfg = JSON.parse(await readFile(join(data, "instance.json"), "utf8"));
	expect([cfg.origin, cfg.port]).toEqual(["http://127.0.0.1:4500", 4500]);

	const { data: bad } = await fixture();
	await expect(
		cmd(
			bad,
			"init",
			"--origin",
			"http://192.168.1.2:4310",
			"--listen",
			"0.0.0.0",
		),
	).rejects.toThrow();
	await expect(cmd(bad, "init", "--listen", "0.0.0.0")).rejects.toThrow();
	await expect(stat(bad)).rejects.toThrow();
}, 90_000);
