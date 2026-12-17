// scripts/build-binary.mjs resolves this import to the built Nitro server, which
// starts listening when loaded and exports nothing the local commands use.
declare module "toolstile:server" {}

// scripts/build-binary.mjs generates this module: the embedded files' paths inside the
// executable, keyed by PGlite file name and by migration path.
declare module "toolstile:assets" {
	export const assets: Record<
		"pglite.wasm" | "initdb.wasm" | "pglite.data",
		string
	>;
	export const migrations: Record<string, string>;
}
