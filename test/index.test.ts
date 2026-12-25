import { exports } from "cloudflare:workers";
import { cooldownFor, fingerprint } from "../src/key-pool";
import { afterEach, expect, it, vi } from "vite-plus/test";
import worker from "../src/index";

const env = {
	GATEWAY_TOKEN: "test-token",
	CONTEXT7_API_KEYS: "key-a,key-b",
};
const endpoint = "https://gateway.example/mcp";
const auth = { Authorization: "Bearer test-token" };

afterEach(() => {
	vi.restoreAllMocks();
});

it.each(["https://ctx7gw.example.com", "http://localhost:5173"])(
	"serves a public config template for %s without forwarding secrets or query parameters",
	async (origin) => {
		const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
		const response = await worker.fetch(new Request(`${origin}/?test=1`), env);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("application/json");
		expect(await response.json()).toEqual({
			mcpServers: {
				context7: {
					type: "http",
					url: `${origin}/mcp`,
					headers: { Authorization: "Bearer <YOUR_GATEWAY_TOKEN>" },
				},
			},
		});
		expect(upstream).not.toHaveBeenCalled();
	},
);

it("serves only GET and HEAD at the root", async () => {
	const root = new URL("/", endpoint);
	const head = await worker.fetch(new Request(root, { method: "HEAD" }), env);
	expect(head.status).toBe(200);
	expect(head.body).toBeNull();
	const postResponse = await worker.fetch(new Request(root, { method: "POST" }), env);
	expect(postResponse.status).toBe(405);
	expect(postResponse.headers.get("Allow")).toBe("GET, HEAD");
});

it("rejects invalid routes, credentials and missing secrets before contacting Context7", async () => {
	const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
	expect((await worker.fetch(new Request(endpoint + "/other"), env)).status).toBe(404);
	expect((await worker.fetch(new Request(endpoint, { method: "PUT" }), env)).status).toBe(405);
	expect((await worker.fetch(new Request(endpoint), env)).status).toBe(401);
	const request = new Request(endpoint, { headers: auth });
	expect((await worker.fetch(request, { ...env, GATEWAY_TOKEN: "other" })).status).toBe(401);
	expect((await worker.fetch(request, { ...env, CONTEXT7_API_KEYS: " , , " })).status).toBe(503);
	expect(upstream).not.toHaveBeenCalled();
});

it.each([
	["only", 0.99, "only"],
	["key-a, key-b, ,key-a, key-c", 0.4, "key-b"],
	["key-a, key-b, ,key-a, key-c", 0.7, "key-c"],
] as const)("selects from distinct non-empty keys in %s at %s", async (keys, random, expected) => {
	vi.spyOn(Math, "random").mockReturnValue(random);
	const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
	await worker.fetch(new Request(endpoint, { headers: auth }), { ...env, CONTEXT7_API_KEYS: keys });
	const headers = new Headers(upstream.mock.calls[0]?.[1]?.headers);
	expect(headers.get("Authorization")).toBe(`Bearer ${expected}`);
});

it("rejects legacy and malformed session IDs before contacting Context7", async () => {
	const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
	for (const id of ["2.abc", "01.abc", "-1.abc", "0.", "abc"]) {
		const request = new Request(endpoint, { headers: { ...auth, "Mcp-Session-Id": id } });
		expect((await worker.fetch(request, env)).status).toBe(404);
	}
	expect(upstream).not.toHaveBeenCalled();
});

it("streams the original body, forwards MCP headers and replaces client credentials", async () => {
	vi.spyOn(Math, "random").mockReturnValue(0.1);
	const body = '{ "jsonrpc": "2.0", "method": "tools/list", "id": 1 }';
	const request = new Request(endpoint + "?experimental=1", {
		method: "POST",
		body,
		headers: {
			...auth,
			Accept: "application/json, text/event-stream",
			"Content-Type": "application/json",
			"Mcp-Protocol-Version": "2025-11-25",
			Cookie: "private=1",
			CONTEXT7_API_KEY: "untrusted",
		},
	});
	const stream = new Response("data: hello\n\n", {
		headers: { "Content-Type": "text/event-stream" },
	});
	const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(stream);
	const response = await worker.fetch(request, env);
	const [url, init] = upstream.mock.calls[0] ?? [];
	expect(url).toBe("https://mcp.context7.com/mcp?experimental=1");
	expect(init?.method).toBe("POST");
	expect(init?.redirect).toBe("manual");
	expect(await new Response(init?.body).text()).toBe(body);
	const headers = new Headers(init?.headers);
	expect(headers.get("Authorization")).toBe("Bearer key-a");
	expect(headers.get("Accept")).toBe("application/json, text/event-stream");
	expect(headers.get("Mcp-Protocol-Version")).toBe("2025-11-25");
	expect(headers.has("Cookie")).toBe(false);
	expect(headers.has("CONTEXT7_API_KEY")).toBe(false);
	expect(response.body).toBe(stream.body);
	expect(await response.text()).toBe("data: hello\n\n");
});

it("restores the upstream session ID in a large pool", async () => {
	const pool = {
		...env,
		CONTEXT7_API_KEYS: Array.from({ length: 12 }, (_, i) => `key-${i}`).join(","),
	};
	vi.spyOn(Math, "random").mockReturnValueOnce(0.99).mockReturnValue(0.1);
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response(null, { headers: { "Mcp-Session-Id": "abc.123" } }))
		.mockResolvedValueOnce(new Response(null, { status: 204 }));
	const first = await worker.fetch(new Request(endpoint, { method: "POST", headers: auth }), pool);
	const session = first.headers.get("Mcp-Session-Id");
	expect(session).toBeTruthy();
	const request = new Request(endpoint, {
		method: "DELETE",
		headers: { ...auth, "Mcp-Session-Id": session ?? "" },
	});
	expect((await worker.fetch(request, pool)).status).toBe(204);
	for (const [, init] of upstream.mock.calls) {
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer key-11");
	}
	expect(new Headers(upstream.mock.calls[1]?.[1]?.headers).get("Mcp-Session-Id")).toBe("abc.123");
});

const query = JSON.stringify({
	jsonrpc: "2.0",
	id: 1,
	method: "tools/call",
	params: { name: "query-docs", arguments: { query: "café" } },
});

function post(body = query) {
	return new Request(endpoint, {
		method: "POST",
		headers: { ...auth, "Content-Type": "application/json" },
		body,
	});
}

it("retries read-only requests byte-for-byte and shares cooldowns across requests and key reordering", async () => {
	vi.spyOn(Math, "random").mockReturnValue(0);
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "Retry-After": "120" } }))
		.mockResolvedValueOnce(new Response("ok"))
		.mockResolvedValueOnce(new Response("ok"));
	const pool = { ...env, CONTEXT7_API_KEYS: "exhausted,spare" };
	expect(await (await worker.fetch(post(), pool)).text()).toBe("ok");
	expect(
		await (
			await worker.fetch(post(), { ...pool, CONTEXT7_API_KEYS: "replacement,exhausted" })
		).text(),
	).toBe("ok");
	expect(
		upstream.mock.calls.map(([, init]) => new Headers(init?.headers).get("Authorization")),
	).toEqual(["Bearer exhausted", "Bearer spare", "Bearer replacement"]);
	for (const [, init] of upstream.mock.calls) {
		expect(await new Response(init?.body).text()).toBe(query);
	}
	const blocked = await worker.fetch(post(), { ...pool, CONTEXT7_API_KEYS: "exhausted" });
	expect(blocked.status).toBe(429);
	expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(100);
	expect(upstream).toHaveBeenCalledTimes(3);
});

it("does not move a pinned session to a different key", async () => {
	vi.spyOn(Math, "random").mockReturnValue(0);
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response(null, { headers: { "Mcp-Session-Id": "session" } }))
		.mockResolvedValueOnce(new Response(null, { status: 429 }));
	const pool = { ...env, CONTEXT7_API_KEYS: "pinned,backup" };
	const issued = await worker.fetch(post(), pool);
	const session = issued.headers.get("Mcp-Session-Id") ?? "";
	const request = new Request(endpoint, { headers: { ...auth, "Mcp-Session-Id": session } });
	expect((await worker.fetch(request, pool)).status).toBe(429);
	expect((await worker.fetch(request, pool)).status).toBe(429);
	expect(upstream).toHaveBeenCalledTimes(2);
});

it("switches on MCP quota errors but ignores matching text in successful documentation", async () => {
	const content = [{ type: "text", text: "Rate limited or quota exceeded." }];
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content } }),
		)
		.mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result: { content } }));
	const response = await worker.fetch(post(), { ...env, CONTEXT7_API_KEYS: "json1,json2,json3" });
	expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { content } });
	expect(upstream).toHaveBeenCalledTimes(2);
});

it.each(["invalid", query.replace("query-docs", "other-tool"), query + " ".repeat(65_536)])(
	"does not replay malformed, unknown or oversized calls (%#)",
	async (body) => {
		const upstream = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(null, { status: 503 }));
		expect((await worker.fetch(post(body), env)).status).toBe(503);
		expect(upstream).toHaveBeenCalledTimes(1);
		expect(await new Response(upstream.mock.calls[0]?.[1]?.body).text()).toBe(body);
	},
);

it("limits server error retries to one", async () => {
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(null, { status: 502 }));
	expect((await worker.fetch(post(), { ...env, CONTEXT7_API_KEYS: "s1,s2,s3" })).status).toBe(502);
	expect(upstream).toHaveBeenCalledTimes(2);
});

it("persists the longest pause across separate Durable Object stubs and ignores expired reports", async () => {
	const id = await fingerprint("credential");
	const until = Date.now() + 120_000;
	const pool = exports.KeyPool.getByName("test");
	await pool.pause(id, { until, status: 429 });
	await pool.pause(id, { until: until - 10_000, status: 429 });
	await pool.pause("expired", { until: Date.now() - 1, status: 429 });
	expect(await exports.KeyPool.getByName("test").snapshot()).toEqual({
		[id]: { until, status: 429 },
	});
});

it("honors reset timestamps and pauses authentication failures", () => {
	const reset = Math.ceil(Date.now() / 1000) + 300;
	const response = new Response(null, {
		status: 429,
		headers: { "RateLimit-Reset": String(reset) },
	});
	expect(cooldownFor(response, false)?.until).toBe(reset * 1000);
	expect(cooldownFor(new Response(null, { status: 401 }), false)?.status).toBe(503);
});

it("tries each available key once and stops issuing requests until the earliest reset", async () => {
	const pool = { ...env, CONTEXT7_API_KEYS: "busy-a,busy-b,busy-c" };
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response(null, { status: 401 }))
		.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "20" } }))
		.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "90" } }));
	expect((await worker.fetch(post(), pool)).status).toBe(429);
	const blocked = await worker.fetch(post(), pool);
	expect(blocked.status).toBe(429);
	expect(Number(blocked.headers.get("Retry-After"))).toBeLessThanOrEqual(20);
	expect(upstream).toHaveBeenCalledTimes(3);
	expect(
		new Set(upstream.mock.calls.map(([, init]) => new Headers(init?.headers).get("Authorization")))
			.size,
	).toBe(3);
});

it("leaves a live SSE response open without inspecting its body", async () => {
	const stream = new ReadableStream<Uint8Array>();
	const response = new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
	vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
	const result = await worker.fetch(post(), env);
	expect(result.body).toBe(stream);
	expect(result.bodyUsed).toBe(false);
	await result.body?.cancel();
});

it("does not replay an invalid MCP tools/call even when the method and name match", async () => {
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(null, { status: 503 }));
	const invalid = JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "query-docs", arguments: 123 },
	});
	expect((await worker.fetch(post(invalid), env)).status).toBe(503);
	expect(upstream).toHaveBeenCalledTimes(1);
});

it("keeps an issued session on the same credential after key reorder", async () => {
	vi.spyOn(Math, "random").mockReturnValue(0);
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response(null, { headers: { "Mcp-Session-Id": "opaque.id" } }))
		.mockResolvedValueOnce(new Response(null));
	const issued = await worker.fetch(post(), env);
	const session = issued.headers.get("Mcp-Session-Id") ?? "";
	const request = new Request(endpoint, { headers: { ...auth, "Mcp-Session-Id": session } });
	const reordered = { ...env, CONTEXT7_API_KEYS: "key-b,key-a" };
	expect((await worker.fetch(request, reordered)).status).toBe(200);
	const headers = new Headers(upstream.mock.calls[1]?.[1]?.headers);
	expect(headers.get("Authorization")).toBe("Bearer key-a");
	expect(headers.get("Mcp-Session-Id")).toBe("opaque.id");
});

it("rejects a stale session after its credential is replaced", async () => {
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(null, { headers: { "Mcp-Session-Id": "old" } }));
	const issued = await worker.fetch(post(), { ...env, CONTEXT7_API_KEYS: "original" });
	const session = issued.headers.get("Mcp-Session-Id") ?? "";
	const request = new Request(endpoint, { headers: { ...auth, "Mcp-Session-Id": session } });
	expect((await worker.fetch(request, { ...env, CONTEXT7_API_KEYS: "rotated" })).status).toBe(404);
	expect(upstream).toHaveBeenCalledTimes(1);
});

it("does not disable the entire pool after a resource-specific permission denial", async () => {
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response("Private library forbidden", { status: 403 }))
		.mockResolvedValue(new Response("ok"));
	const pool = { ...env, CONTEXT7_API_KEYS: "one,two" };
	expect((await worker.fetch(post(), pool)).status).toBe(403);
	expect(upstream).toHaveBeenCalledTimes(1);
	expect((await worker.fetch(post(), { ...env, CONTEXT7_API_KEYS: "one" })).status).toBe(200);
	expect((await worker.fetch(post(), { ...env, CONTEXT7_API_KEYS: "two" })).status).toBe(200);
});

it("skips the upstream entirely when a request has already been cancelled", async () => {
	const controller = new AbortController();
	controller.abort();
	const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("aborted"));
	await worker.fetch(new Request(post(), { signal: controller.signal }), env);
	expect(upstream).not.toHaveBeenCalled();
});

it("does not apply the default minute-long cooldown to Retry-After zero", async () => {
	const pool = { ...env, CONTEXT7_API_KEYS: "reset-immediately" };
	const upstream = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "0" } }))
		.mockResolvedValueOnce(new Response("ok"));
	expect((await worker.fetch(post(), pool)).status).toBe(429);
	expect((await worker.fetch(post(), pool)).status).toBe(200);
	expect(upstream).toHaveBeenCalledTimes(2);
});
