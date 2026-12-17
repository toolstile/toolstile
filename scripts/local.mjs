import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Runs the local instance commands from a source checkout on Bun (`vp run local`). The
// single executable (scripts/build-binary.mjs) runs the same commands with its
// embedded files.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const server = join(root, "apps/web/.output/server/index.mjs");
// Bun runs TypeScript itself; Node needs tsx.
if (!process.versions.bun) (await import("tsx/esm/api")).register();
const { runLocal } = await import("./local-commands.ts");
if (process.argv[2] === "start" && !existsSync(server))
	throw new Error("Build first with vp run build");
await runLocal(process.argv.slice(2), {
	name: "vp run local",
	version: "source checkout",
	migrationsFolder: () => join(root, "apps/web/postgres-migrations"),
	startServer: () => import(pathToFileURL(server).href),
});
