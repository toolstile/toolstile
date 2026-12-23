import { tracingSrvxPlugins } from "#nitro/virtual/tracing";
import { definePlugin } from "nitro";

export default definePlugin(() => {
	if (import.meta.dev) return;
	// srvx ignores SIGTERM and SIGINT when CI or TEST is set, unless told otherwise.
	// Nitro's server entry has no setting for it, but it creates the server after this
	// plugin runs and passes it these srvx plugins, the only ones it accepts.
	tracingSrvxPlugins.push((server) => {
		server.options.gracefulShutdown = true;
	});
});
