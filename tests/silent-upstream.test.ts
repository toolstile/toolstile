import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { runsOnBun } from "./pinned-connections";

it("leaves a silent request on Bun to its own signal, not Bun's idle limit", async () => {
	const { stdout } = await promisify(execFile)(
		runsOnBun ? process.execPath : resolve("node_modules/.bin/bun"),
		["--no-env-file", resolve("tests/fixtures/silent-upstream.ts")],
		{
			env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1" },
			timeout: 25_000,
		},
	);
	expect(JSON.parse(stdout)).toEqual({
		// Shows that the small limit applies in that process.
		plain: "TimeoutError",
		kept: ["answered", "first answered"],
		stopped: ["stopped by its signal", "stopped by its signal"],
	});
});
