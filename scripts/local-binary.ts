import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assets, migrations } from "toolstile:assets";
import { providePGliteArtifacts } from "../packages/database/src/pglite";
import { runLocal } from "./local-commands";

// Replaced at build time with the release version.
declare const TOOLSTILE_VERSION: string;

const args = process.argv.slice(2);

try {
	if (args[0] !== "version")
		providePGliteArtifacts({
			pgliteWasmModule: await WebAssembly.compile(
				readFileSync(assets["pglite.wasm"]),
			),
			initdbWasmModule: await WebAssembly.compile(
				readFileSync(assets["initdb.wasm"]),
			),
			fsBundle: new Blob([readFileSync(assets["pglite.data"])]),
		});
	await runLocal(args, {
		name: "toolstile-server",
		version: TOOLSTILE_VERSION,
		migrationsFolder() {
			// The migrator reads a folder, so write this release's journal to a private
			// temporary one for the life of the process.
			const folder = mkdtempSync(join(tmpdir(), "toolstile-migrations-"));
			process.once("exit", () =>
				rmSync(folder, { recursive: true, force: true }),
			);
			for (const [name, path] of Object.entries(migrations)) {
				const file = join(folder, name);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, readFileSync(path));
			}
			return folder;
		},
		// scripts/build-binary.mjs resolves this to the built Nitro server.
		startServer: () => import("toolstile:server"),
	});
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
