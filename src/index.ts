import { exports } from "cloudflare:workers";
import type { Cooldown } from "./key-pool";
import { cooldownFor } from "./key-pool";
import { isQuotaError, prepareRequest } from "./replay";
import type { Credential } from "./routing";
import { bindSession, configuredKeys, routeKeys } from "./routing";

export { KeyPool } from "./key-pool";

const upstream = "https://mcp.context7.com/mcp";
const forwardedHeaders = new Set([
	"accept",
	"content-type",
	"content-encoding",
	"last-event-id",
	"user-agent",
]);

function clientConfig(origin: string, method: string): Response {
	if (method !== "GET" && method !== "HEAD") {
		return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
	}
	const config = {
		mcpServers: {
			context7: {
				type: "http",
				url: `${origin}/mcp`,
				headers: { Authorization: "Bearer <YOUR_GATEWAY_TOKEN>" },
			},
		},
	};
	return new Response(method === "HEAD" ? null : JSON.stringify(config, null, 2), {
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/") {
			return clientConfig(url.origin, request.method);
		}
		if (url.pathname !== "/mcp") {
			return new Response(null, { status: 404 });
		}
		if (!["GET", "POST", "DELETE"].includes(request.method)) {
			return new Response(null, { status: 405, headers: { Allow: "GET, POST, DELETE" } });
		}

		const keys = configuredKeys(env.CONTEXT7_API_KEYS);
		if (!env.GATEWAY_TOKEN || keys.length === 0) {
			return new Response("Gateway not configured", { status: 503 });
		}
		if (request.headers.get("Authorization") !== `Bearer ${env.GATEWAY_TOKEN}`) {
			return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
		}
		if (request.signal.aborted) {
			return new Response(null, { status: 499 });
		}

		const headers = new Headers();
		for (const [name, value] of request.headers) {
			if (forwardedHeaders.has(name) || name.startsWith("mcp-")) {
				headers.set(name, value);
			}
		}

		const candidates = await routeKeys(keys, headers);
		if (candidates.length === 0) {
			return new Response(null, { status: 404 });
		}
		return forward(request, upstream + url.search, headers, candidates);
	},
} satisfies ExportedHandler<Env>;

async function forward(
	request: Request,
	url: string,
	headers: Headers,
	candidates: ReadonlyArray<Credential>,
): Promise<Response> {
	const pool = exports.KeyPool.getByName("global");
	const initial = await pool.snapshot().catch(() => undefined);
	if (!initial) {
		return new Response("Key pool unavailable", { status: 503 });
	}
	let available = candidates.filter(({ id }) => !initial[id]);
	if (!available.length) {
		return unavailable(candidates.map(({ id }) => initial[id]));
	}

	const payload = await prepareRequest(request, available.length > 1);
	let retriedServerError = false;
	while (!request.signal.aborted) {
		const [credential] = available.splice(Math.floor(Math.random() * available.length), 1);
		if (!credential) {
			return new Response("Key pool unavailable", { status: 503 });
		}
		const outgoing = new Headers(headers);
		outgoing.set("Authorization", `Bearer ${credential.key}`);
		let response: Response;
		try {
			response = await fetch(url, {
				method: request.method,
				headers: outgoing,
				body: payload.body,
				redirect: "manual",
				signal: request.signal,
			});
		} catch {
			return new Response("Context7 unavailable", { status: 502 });
		}

		const cooldown = cooldownFor(response, await isQuotaError(response));
		if (cooldown) {
			const updated = await pool.pause(credential.id, cooldown).catch(() => undefined);
			if (!updated) {
				return bindSession(response, credential);
			}
			available = available.filter(({ id }) => !updated[id]);
		} else if (response.status >= 500 && !retriedServerError) {
			retriedServerError = true;
		} else {
			return bindSession(response, credential);
		}

		if (!payload.replayable || available.length === 0) {
			return bindSession(response, credential);
		}
		void response.body?.cancel().catch(() => {});
	}
	return new Response(null, { status: 499 });
}

function unavailable(entries: Array<Cooldown | undefined>): Response {
	const first = entries.filter((entry) => entry !== undefined).sort((a, b) => a.until - b.until)[0];
	if (!first) {
		return new Response("Key pool unavailable", { status: 503 });
	}
	const seconds = Math.max(1, Math.ceil((first.until - Date.now()) / 1000));
	return new Response("Context7 key unavailable", {
		status: first.status,
		headers: { "Retry-After": String(seconds) },
	});
}
