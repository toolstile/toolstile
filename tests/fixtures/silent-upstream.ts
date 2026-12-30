import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createDestinationPolicy } from "../../packages/gateway/src/network";

// Run by silent-upstream.test.ts with a small BUN_CONFIG_HTTP_IDLE_TIMEOUT, which Bun reads
// once at start. The server says nothing until Bun has given up a request of its own.
const waiting: ServerResponse[] = [];
let arrived = 0;
let allArrived = () => {};
const server = createServer((request, response) => {
	if (request.url === "/body") {
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write("first ");
	}
	waiting.push(response);
	if (++arrived === 4) allArrived();
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const { port } = server.address() as AddressInfo;
const { fetch: send } = createDestinationPolicy({ allowPrivateNetworks: true });
const stop = new AbortController();
const guarded = (path: string, signal?: AbortSignal) =>
	send(`http://127.0.0.1:${port}${path}`, {
		method: "POST",
		body: "{}",
		signal,
	})
		.then((response) => response.text())
		.catch((error: Error) => error.message);

const reached = new Promise<void>((done) => {
	allArrived = done;
});
const kept = [guarded("/headers"), guarded("/body")];
const stopped = [
	guarded("/headers", stop.signal),
	guarded("/body", stop.signal),
];
await reached;
const plain = await fetch(`http://127.0.0.1:${port}/headers`).then(
	() => "answered",
	(error: Error) => error.name,
);
stop.abort(new Error("stopped by its signal"));
const ended = await Promise.all(stopped);
for (const response of waiting) response.end("answered");
console.log(
	JSON.stringify({ plain, kept: await Promise.all(kept), stopped: ended }),
);
process.exit(0);
