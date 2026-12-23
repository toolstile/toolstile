// Nitro resolves this module when it bundles the server; it publishes no types for it.
declare module "#nitro/virtual/tracing" {
	export const tracingSrvxPlugins: ((server: {
		options: { gracefulShutdown?: boolean };
	}) => void)[];
}
