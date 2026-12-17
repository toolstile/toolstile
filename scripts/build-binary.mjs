import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createReadStream,
	createWriteStream,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { constants, createBrotliCompress } from "node:zlib";

// Builds dist/toolstile-server-<os>-<arch> with Bun: the local PGlite instance commands,
// the production server, PGlite's WASM and the migrations in one executable. Bun
// cross-compiles, so one machine can build every published platform.
if (!process.versions.bun) throw new Error("Run with Bun: vp run build:binary");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
/** The published platforms, as `npx toolstile server` downloads them, and the npm
 * package holding Bun's runtime for each. */
const runtimePackages = {
	"darwin-arm64": "bun-darwin-aarch64",
	"linux-arm64": "bun-linux-aarch64",
	"linux-x64": "bun-linux-x64",
};
const platforms = Object.keys(runtimePackages);
const bunVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
	.devDependencies.bun;
if (process.versions.bun !== bunVersion)
	throw new Error(
		`Build with Bun ${bunVersion} from package.json (running ${process.versions.bun}); use vp run build:binary`,
	);
const { values } = parseArgs({
	options: {
		version: { type: "string", default: process.env.TOOLSTILE_VERSION },
		// A published platform to build, repeatable; `all` builds every one. Defaults to
		// the platform running the build.
		target: { type: "string", multiple: true },
		// Also write <executable>.br, the compressed file a release publishes.
		compress: { type: "boolean", default: false },
	},
});
const version = values.version ?? gitVersion();
const requested = values.target ?? [`${process.platform}-${process.arch}`];
const targets = requested.includes("all") ? platforms : requested;
for (const target of targets)
	if (!platforms.includes(target))
		throw new Error(
			`No executable for ${target}; available: ${platforms.join(", ")}`,
		);
const out = join(root, "dist");
const work = join(out, "binary");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

execFileSync("vp", ["run", "build"], {
	cwd: root,
	stdio: "inherit",
	env: { ...process.env, TOOLSTILE_INLINE_ASSETS: "1" },
});
const serverOutput = join(root, "apps/web/.output/server");
const server = join(serverOutput, "index.mjs");
// Each public asset entry carries its bytes as base64 `data` only in an inline build.
const output = readFileSync(server, "utf8");
const publicAssets = output.match(/"path": "\.\.\/public\//g)?.length ?? 0;
if (!publicAssets || output.match(/"data": "/g)?.length !== publicAssets)
	throw new Error(
		"The server output serves assets from disk; build it with TOOLSTILE_INLINE_ASSETS=1",
	);

// File imports embed each file; in the executable they evaluate to its embedded path.
const pglite = dirname(
	createRequire(join(root, "packages/database/package.json")).resolve(
		"@electric-sql/pglite",
	),
);
const migrations = join(root, "apps/web/postgres-migrations");
const embedded = [];
const imports = [];
const embed = (key, path) => {
	const id = `file${imports.length}`;
	imports.push(
		`import ${id} from ${JSON.stringify(path)} with { type: "file" };`,
	);
	embedded.push(`${JSON.stringify(key)}: ${id}`);
};
for (const name of ["pglite.wasm", "initdb.wasm", "pglite.data"])
	embed(name, join(pglite, name));
const pgliteFiles = embedded.splice(0);
for (const file of readdirSync(migrations, {
	recursive: true,
	withFileTypes: true,
}))
	if (file.isFile()) {
		const path = join(file.parentPath, file.name);
		embed(relative(migrations, path), path);
	}
const assetModule = join(work, "assets.mjs");
writeFileSync(
	assetModule,
	[
		...imports,
		`export const assets = { ${pgliteFiles.join(", ")} };`,
		`export const migrations = { ${embedded.join(", ")} };`,
	].join("\n"),
);

for (const target of targets) {
	const name = `toolstile-server-${target}`;
	const runtime = await bunRuntime(target);
	const executable = join(out, name);
	for (const file of [executable, `${executable}.br`, `${executable}.sha256`])
		rmSync(file, { force: true });
	const result = await Bun.build({
		entrypoints: [join(root, "scripts/local-binary.ts")],
		compile: {
			target: `bun-${target}`,
			// The runtime checked against the lockfile; Bun downloads nothing itself.
			executablePath: runtime,
			outfile: executable,
			// A smaller heap that is collected sooner: peak memory matches Node.js
			// instead of nearly doubling under load, at the same throughput.
			execArgv: ["--smol"],
			// Never read .env or bunfig.toml from the directory the instance starts in.
			autoloadDotenv: false,
			autoloadBunfig: false,
		},
		minify: { syntax: true },
		define: { TOOLSTILE_VERSION: JSON.stringify(version) },
		// pg loads its optional native binding only when asked to; it is never installed.
		external: ["pg-native"],
		plugins: [
			{
				name: "toolstile",
				setup(build) {
					build.onResolve({ filter: /^toolstile:server$/ }, () => ({
						path: server,
					}));
					build.onResolve({ filter: /^toolstile:assets$/ }, () => ({
						path: assetModule,
					}));
					// Nitro keeps CommonJS requires of external packages (react, from a shim)
					// as calls through createRequire, which the bundler cannot follow. As
					// plain requires they are bundled; otherwise the executable would look
					// for node_modules on disk.
					build.onLoad({ filter: /\.mjs$/ }, ({ path }) => {
						if (!path.startsWith(serverOutput)) return undefined;
						const contents = readFileSync(path, "utf8").replace(
							/\b__require\("([^"]+)"\)/g,
							(call, id) =>
								isBuiltin(id) ? call : `require(${JSON.stringify(id)})`,
						);
						return { contents, loader: "js" };
					});
				},
			},
		],
	});
	if (!result.success) {
		for (const message of result.logs) console.error(message);
		throw new Error(`Building ${name} failed`);
	}
	// Bun signs a macOS executable ad hoc, which Apple silicon requires to run it.
	const digest = createHash("sha256")
		.update(readFileSync(executable))
		.digest("hex");
	writeFileSync(`${executable}.sha256`, `${digest}  ${name}\n`);
	if (values.compress) {
		const { BROTLI_PARAM_LGWIN, BROTLI_PARAM_QUALITY, BROTLI_PARAM_SIZE_HINT } =
			constants;
		await pipeline(
			createReadStream(executable),
			createBrotliCompress({
				params: {
					[BROTLI_PARAM_QUALITY]: 9,
					[BROTLI_PARAM_LGWIN]: 24,
					[BROTLI_PARAM_SIZE_HINT]: statSync(executable).size,
				},
			}),
			createWriteStream(`${executable}.br`),
		);
	}
	console.log(`Built ${relative(root, executable)} (${version})`);
}

/**
 * Bun's runtime for `target`, from the npm package the lockfile pins: the tarball must
 * match the lockfile's integrity hash before its executable is embedded in a release.
 */
async function bunRuntime(target) {
	const name = runtimePackages[target];
	const lockfile = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
	const integrity = lockfile.match(
		new RegExp(
			`\\n  '@oven/${name}@${bunVersion.replaceAll(".", "\\.")}':\\n    resolution: \\{integrity: (sha512-[A-Za-z0-9+/]+={0,2})\\}`,
		),
	)?.[1];
	if (!integrity)
		throw new Error(`pnpm-lock.yaml pins no @oven/${name}@${bunVersion}`);
	const url = `https://registry.npmjs.org/@oven/${name}/-/${name}-${bunVersion}.tgz`;
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
	const tarball = Buffer.from(await response.arrayBuffer());
	const digest = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
	if (digest !== integrity)
		throw new Error(`${url} does not match its pnpm-lock.yaml integrity`);
	const folder = join(work, name);
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "package.tgz"), tarball);
	execFileSync("tar", ["-xzf", "package.tgz", "package/bin/bun"], {
		cwd: folder,
	});
	return join(folder, "package/bin/bun");
}

function gitVersion() {
	try {
		return execFileSync("git", ["describe", "--tags", "--always", "--dirty"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
	} catch {
		return "dev";
	}
}
