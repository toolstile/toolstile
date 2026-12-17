import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	assertIdentity,
	assertStorageOwnership,
	atomicWrite,
	auditResources,
	databaseMatches,
	processes,
	recoverLaunch,
	runLifecycle,
	stopGroup,
	stopOwnedProcesses,
	unprivilegedPort,
	verifyGroup,
	withLock,
} from "../scripts/worktree-resources.mjs";

const fsFaults = vi.hoisted(() => ({ mkdir: false, marker: false }));
vi.mock("node:fs", async (importOriginal) => {
	const orig = await importOriginal();
	return {
		...orig,
		mkdirSync(p, ...a) {
			if (fsFaults.mkdir && String(p).includes("/data-task-")) {
				fsFaults.mkdir = false;
				throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
			}
			return orig.mkdirSync(p, ...a);
		},
		writeFileSync(p, ...a) {
			if (
				fsFaults.marker &&
				String(p).includes("/data-task-") &&
				String(p).endsWith("/owner")
			) {
				fsFaults.marker = false;
				throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
			}
			return orig.writeFileSync(p, ...a);
		},
	};
});

const dirs = [];
const temp = () => {
	const p = mkdtempSync(join(tmpdir(), "worktree-owner-"));
	dirs.push(p);
	return p;
};
afterEach(() => {
	fsFaults.mkdir = fsFaults.marker = false;
	for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true });
});

const state = {
	pid: 100,
	pgid: 100,
	port: 4711,
	fingerprint: "original",
	worktree: "/tmp/worktree-a",
};
const leader = {
	pid: 100,
	pgid: 100,
	fingerprint: "original",
	command: "vp dev --host 127.0.0.1 --port 4711",
};
const config = {
	envPath: "apps/web/.env",
	appDir: "apps/web",
	portStart: 4400,
};

function lifecycleFixture({ mainOnly = false } = {}) {
	const repo = realpathSync(temp());
	const git = (...args) =>
		execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
	git("init", "--initial-branch=main");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"--allow-empty",
		"-m",
		"fixture",
	);
	const checkout = mainOnly ? repo : join(temp(), "task");
	if (!mainOnly)
		git("worktree", "add", "-b", "runtime/task.with-slashes", checkout);
	mkdirSync(join(repo, "apps/web"), { recursive: true });
	mkdirSync(join(checkout, "apps/web"), { recursive: true });
	let fail = false;
	const run = async (ctx, args) => {
		if (fail) {
			fail = false;
			throw new Error("injected failure");
		}
		if (args[0] === "run" && args[1] === "db:migrate")
			writeFileSync(join(ctx.directory, "data.sqlite"), "fixture");
	};
	const options = {
		cwd: checkout,
		run,
		...(mainOnly ? { allowMain: true } : {}),
	};
	const folder = join(repo, ".git/toolstile-worktree-resources");
	const manifest = () =>
		join(
			folder,
			readdirSync(folder).find((n) => n.endsWith(".json")),
		);
	return {
		repo,
		checkout,
		options,
		folder,
		manifest,
		record: () => JSON.parse(readFileSync(manifest(), "utf8")),
		event: (cmd, s = config) => runLifecycle(s, cmd, options),
		failNext: () => {
			fail = true;
		},
	};
}

describe("process cleanup, recovery and ownership", () => {
	it("verifies process/port/storage/DB identity, escalates stopGroup, enforces locks and atomic writes", async () => {
		const signals = [];
		await expect(
			stopGroup(state, {
				processes: () => [{ ...leader, fingerprint: "reused" }],
				signal: (...a) => signals.push(a),
			}),
		).rejects.toThrow("identity changed");
		expect(() =>
			verifyGroup(state, [{ pid: 101, pgid: 100, command: "unrelated" }]),
		).toThrow("ambiguous");

		let members = [leader];
		await stopGroup(state, {
			processes: () => members,
			delay: async () => {},
			signal: (...a) => {
				signals.push(a);
				if (a[1] === "SIGKILL") members = [];
			},
		});
		expect(signals).toEqual([
			[100, "SIGTERM"],
			[100, "SIGKILL"],
		]);
		await expect(
			stopGroup(state, {
				processes: () => [leader],
				delay: async () => {},
				signal: () => {},
			}),
		).rejects.toThrow("survived");

		for (const p of [1024, 4711, 65535]) expect(unprivilegedPort(p)).toBe(true);
		for (const p of [0, 80, 1023, 65536, 4711.5, "4711"])
			expect(unprivilegedPort(p)).toBe(false);
		expect(() => recoverLaunch({ launchPort: 1023 }, [])).toThrow(
			"invalid startup port",
		);
		expect(
			recoverLaunch(
				{
					launchPort: 4711,
					launchPid: 100,
					worktree: state.worktree,
					process: state,
				},
				[leader],
			),
		).toEqual(state);
		expect(() =>
			recoverLaunch({ launchPort: 4711, launchPid: 100 }, [
				{ ...leader, pgid: 200 },
			]),
		).toThrow("ambiguous");
		await expect(
			stopOwnedProcesses(
				{ port: 4711 },
				{ processes: () => [], portOpen: async () => true },
			),
		).rejects.toThrow("still listening");
		await stopOwnedProcesses(
			{ phase: "stopped", port: 4711 },
			{ processes: () => [], portOpen: async () => true },
		);

		const file = join(temp(), "records", "a.json");
		atomicWrite(file, { generation: 2 });
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
		await withLock(file, async () => {
			await expect(withLock(file, async () => {})).rejects.toThrow(
				"another lifecycle command",
			);
		});
		writeFileSync(
			`${file}.lock`,
			JSON.stringify({ pid: 2147483647, fingerprint: "gone" }),
		);
		await withLock(file, async () => {});
		writeFileSync(`${file}.lock`, "{}");
		await expect(withLock(file, async () => {})).rejects.toThrow(
			"unreadable lock",
		);

		expect(
			processes().find((p) => p.pid === process.pid).fingerprint,
		).toHaveLength(64);
		expect(databaseMatches("toolstile_wt_a_sso", "toolstile_wt_a")).toBe(true);
		expect(databaseMatches("toolstile_wt_a-b", "toolstile_wt_a")).toBe(false);
		const id = { host: "localhost", port: "5432", system: "old" };
		expect(() => assertIdentity({ ...id, system: "new" }, id)).toThrow(
			"identity changed",
		);
		const parent = realpathSync(temp()),
			dir = join(parent, "owned"),
			alias = join(parent, "alias");
		mkdirSync(dir);
		writeFileSync(join(dir, "owner"), "gen1");
		expect(() => assertStorageOwnership(dir, "gen1")).not.toThrow();
		expect(() => assertStorageOwnership(dir, "gen2")).toThrow(
			"owner marker changed",
		);
		symlinkSync(dir, alias);
		expect(() => assertStorageOwnership(alias, "gen1")).toThrow(
			"owner marker changed",
		);
	});
});

describe("provider-neutral lifecycle events", () => {
	it("runs setup/stop/resume/check/teardown, main guard, legacy audit, adapter hooks and ENOSPC recovery", async () => {
		const f = lifecycleFixture();
		await expect(
			f.event("setup", { ...config, portStart: 1023 }),
		).rejects.toThrow("portStart");
		await expect(f.event("check")).rejects.toThrow("no lifecycle");
		f.failNext();
		await expect(f.event("setup")).rejects.toThrow("injected");
		const gen = f.record().id;
		await f.event("resume");
		expect(f.record().id).toBe(gen);
		expect((await f.event("check")).phase).toBe("ready");
		await f.event("stop");
		expect(f.record().phase).toBe("stopped");
		await f.event("teardown");
		await f.event("teardown");
		expect(existsSync(join(f.checkout, config.envPath))).toBe(false);

		const main = lifecycleFixture({ mainOnly: true });
		await expect(
			runLifecycle(config, "setup", { ...main.options, allowMain: false }),
		).rejects.toThrow("explicit --main");
		writeFileSync(join(main.checkout, config.envPath), "unknown");
		await expect(main.event("setup")).rejects.toThrow("unknown ownership");

		mkdirSync(f.folder, { recursive: true });
		atomicWrite(join(f.folder, "legacy.json"), {
			version: 1,
			worktree: f.checkout,
		});
		expect((await auditResources(config, f.repo)).notes.join(" ")).toContain(
			"legacy or unknown",
		);

		const calls = [];
		const adapter = {
			...config,
			beforeSetup: async () => calls.push("prepare"),
			install: async () => calls.push("install"),
			checkReady: async () => calls.push("check"),
			beforeTeardown: async () => {
				throw new Error("dependency changed");
			},
		};
		const f2 = lifecycleFixture();
		await f2.event("setup", adapter);
		expect(calls).toEqual(["prepare", "install", "check"]);
		await expect(f2.event("teardown", adapter)).rejects.toThrow(
			"dependency changed",
		);

		const f3 = lifecycleFixture();
		fsFaults.mkdir = true;
		await expect(f3.event("setup")).rejects.toMatchObject({ code: "ENOSPC" });
		await f3.event("resume");
		await f3.event("teardown");
		const f4 = lifecycleFixture();
		fsFaults.marker = true;
		await expect(f4.event("setup")).rejects.toMatchObject({ code: "ENOSPC" });
		const dir4 = f4.record().server.directory;
		writeFileSync(join(dir4, "foreign"), "keep");
		await expect(f4.event("resume")).rejects.toThrow("unknown resources");
		rmSync(join(dir4, "foreign"));
		await f4.event("teardown");
	});

	it.each(["directory", "environment", "marker"])(
		"refuses %s symlink substitution on teardown",
		async (kind) => {
			const f = lifecycleFixture();
			await f.event("setup");
			const rec = f.record();
			const target =
				kind === "directory"
					? rec.server.directory
					: kind === "environment"
						? join(f.checkout, config.envPath)
						: join(rec.server.directory, "owner");
			const moved = join(temp(), "retained");
			renameSync(target, moved);
			symlinkSync(moved, target);
			await expect(f.event("teardown")).rejects.toThrow();
			expect(existsSync(moved)).toBe(true);
		},
	);

	it("stops a real process group and runs CLI without provider inheritance", async () => {
		const f = lifecycleFixture();
		await f.event("setup");
		const child = spawn(
			process.execPath,
			["-e", "process.send('ready'); setInterval(()=>{},1000)"],
			{ detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
		);
		try {
			await once(child, "message");
			const cur = processes().find((p) => p.pid === child.pid);
			const rec = f.record();
			rec.process = {
				pid: cur.pid,
				pgid: cur.pgid,
				fingerprint: cur.fingerprint,
				worktree: rec.worktree,
				port: 65001,
			};
			rec.phase = "running";
			atomicWrite(f.manifest(), rec);
			const exit = once(child, "exit");
			await f.event("stop");
			await exit;
			await f.event("teardown");
		} finally {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			if (child.connected) child.disconnect();
		}

		const c = lifecycleFixture(),
			bin = join(temp(), "bin"),
			scripts = join(c.checkout, "scripts");
		mkdirSync(bin);
		mkdirSync(scripts);
		for (const n of [
			"runtime.mjs",
			"worktree-resources.mjs",
			"local-environment.mjs",
		])
			copyFileSync(
				join(import.meta.dirname, "../scripts", n),
				join(scripts, n),
			);
		for (const p of ["git", "ps"])
			symlinkSync(
				execFileSync("which", [p], { encoding: "utf8" }).trim(),
				join(bin, p),
			);
		const vp = join(bin, "vp");
		writeFileSync(
			vp,
			`#!${process.execPath}\nimport {mkdirSync} from 'node:fs';\nif(process.env.SMTP_PASSWORD||process.env.TEST_DATABASE_URL) throw new Error('inherited');\nif(process.argv[2]==='run'&&process.argv[3]==='db:migrate') mkdirSync(process.env.DATABASE_URL,{recursive:true});\n`,
		);
		chmodSync(vp, 0o700);
		const cli = (cmd) =>
			execFileSync(process.execPath, [join(scripts, "runtime.mjs"), cmd], {
				cwd: c.checkout,
				env: {
					...process.env,
					PATH: bin,
					SMTP_PASSWORD: "s",
					TEST_DATABASE_URL: "t",
				},
				encoding: "utf8",
			});
		expect(JSON.parse(cli("setup")).phase).toBe("ready");
		expect(JSON.parse(cli("teardown")).phase).toBe("removed");
		expect(JSON.parse(cli("teardown")).phase).toBe("absent");
	});
});
