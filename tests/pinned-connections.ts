import { vi } from "vitest";

export const runsOnBun = Boolean(process.versions.bun);
export type PinnedConnection = {
	url: string;
	host?: string;
	serverName?: string;
};
/**
 * Bun sends guarded requests to the validated addresses with the runtime's fetch. This
 * records each connection instead of opening it, and refuses it as an unreachable server.
 */
export function recordPinnedConnections() {
	const connections: PinnedConnection[] = [];
	const spy = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input, init) => {
			const options = init as RequestInit & { tls?: { serverName?: string } };
			connections.push({
				url: String(input),
				host: (options.headers as Record<string, string> | undefined)?.host,
				serverName: options.tls?.serverName,
			});
			throw Object.assign(new TypeError("Unable to connect"), {
				code: "ECONNREFUSED",
			});
		});
	return { connections, restore: () => spy.mockRestore() };
}
