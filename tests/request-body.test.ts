import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createMcpGateway,
	handleMcp,
	type Runtime,
} from "../packages/gateway/src/index";
import {
	boundedMcpRequest,
	readJsonBody,
} from "../packages/gateway/src/request-body";

const max = 2 * 1024 * 1024;
const enc = (s: string) => new TextEncoder().encode(s);
const runtime: Runtime = {
	sessionKey: "synthetic:body:agent",
	connections: async () => [],
	admit: async () => {},
	record: async () => {},
	validateDestination: async () => {},
};
const req = (body: BodyInit, headers: Record<string, string> = {}) =>
	new Request("https://gateway.test.invalid/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...headers,
		},
		body,
		duplex: "half",
	} as RequestInit);
const streaming = (chunks: Uint8Array[], cancel = () => {}) =>
	new Request("https://fixture.invalid", {
		method: "POST",
		duplex: "half",
		body: new ReadableStream({
			pull(c) {
				const ch = chunks.shift();
				if (ch) c.enqueue(ch);
				else c.close();
			},
			cancel,
		}),
	} as RequestInit);

afterEach(() => vi.useRealTimers());

describe("MCP ingress body boundary", () => {
	it.each<Record<string, string>>([
		{},
		{ "content-length": "1" },
		{ "mcp-protocol-version": "2026-07-28" },
		{ "mcp-session-id": "existing" },
	])("rejects oversized bodies before routing (%j)", async (headers) => {
		const gw = createMcpGateway();
		try {
			const body = JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { padding: "x".repeat(max) },
			});
			expect((await gw.handle(req(body, headers), runtime)).status).toBe(413);
			expect(gw.size).toBe(0);
			expect((await handleMcp(req(body, headers), runtime)).status).toBe(413);
		} finally {
			await gw.close();
		}
	});

	it("handles declared oversize, streamed overflow, stalled timeout, exact limit and adapter wrapper", async () => {
		const c1 = vi.fn();
		expect(
			(
				(await boundedMcpRequest(
					req(new ReadableStream({ cancel: c1 }, { highWaterMark: 0 }), {
						"content-length": String(max + 1),
					}),
				)) as Response
			).status,
		).toBe(413);
		expect(c1).toHaveBeenCalled();

		const c2 = vi.fn();
		let chunks = 0;
		expect(
			(
				(await boundedMcpRequest(
					req(
						new ReadableStream(
							{
								pull(c) {
									c.enqueue(new Uint8Array(1024 * 1024));
									chunks++;
								},
								cancel: c2,
							},
							{ highWaterMark: 0 },
						),
					),
				)) as Response
			).status,
		).toBe(413);
		expect(chunks).toBe(3);
		expect(c2).toHaveBeenCalled();

		vi.useFakeTimers();
		const c3 = vi.fn(() => new Promise<void>(() => {}));
		const pending = boundedMcpRequest(req(new ReadableStream({ cancel: c3 })));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(((await pending) as Response).status).toBe(408);
		expect(c3).toHaveBeenCalled();
		vi.useRealTimers();

		const exact = await boundedMcpRequest(
			req("x".repeat(max), { "mcp-session-id": "s" }),
		);
		expect(exact).toBeInstanceOf(Request);
		expect((exact as Request).headers.get("mcp-session-id")).toBe("s");

		const orig = req("{}");
		const wrapped = await boundedMcpRequest({
			url: orig.url,
			method: orig.method,
			headers: orig.headers,
			body: orig.body,
			signal: orig.signal,
		} as Request);
		expect(await (wrapped as Request).text()).toBe("{}");
	});
});

describe("application JSON body boundary", () => {
	it("enforces split UTF-8 byte limits, overflow cancellation, deadlines, invalid JSON/UTF-8 and stream errors", async () => {
		const b = enc('"é"');
		expect(await readJsonBody(streaming([b.slice(0, 2), b.slice(2)]), 4)).toBe(
			"é",
		);

		let cancelled = false;
		await expect(
			readJsonBody(
				streaming([enc('"éé'), enc('é"'), enc("x")], () => {
					cancelled = true;
				}),
				4,
			),
		).rejects.toMatchObject({ status: 413 });
		expect(cancelled).toBe(true);

		const adv = streaming([], () => {});
		adv.headers.set("content-length", "100");
		await expect(readJsonBody(adv, 4)).rejects.toMatchObject({ status: 413 });

		for (const body of [
			new ReadableStream({ cancel: () => new Promise(() => {}) }),
			new ReadableStream({
				start(c) {
					c.enqueue(enc("{"));
				},
			}),
			new ReadableStream({
				pull(c) {
					c.enqueue(new Uint8Array());
				},
			}),
		])
			await expect(
				readJsonBody(
					new Request("https://fixture.invalid", {
						method: "POST",
						duplex: "half",
						body,
					} as RequestInit),
					4,
					10,
				),
			).rejects.toMatchObject({ status: 408 });

		for (const bad of [enc("{"), new Uint8Array([0xff]), enc("")])
			await expect(readJsonBody(streaming([bad]), 10)).rejects.toMatchObject({
				status: 400,
			});

		await expect(
			readJsonBody(
				new Request("https://fixture.invalid", {
					method: "POST",
					duplex: "half",
					body: new ReadableStream({
						start(c) {
							c.error(new Error("private"));
						},
					}),
				} as RequestInit),
				4,
			),
		).rejects.toMatchObject({ status: 400, message: "Invalid JSON body" });
	});
});
