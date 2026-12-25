import { DurableObject } from "cloudflare:workers";

export type Cooldown = Readonly<{ until: number; status: 429 | 503 }>;
type Cooldowns = Record<string, Cooldown>;

export class KeyPool extends DurableObject {
	// A single synchronous read/modify/write keeps concurrent failure reports atomic.
	snapshot(): Cooldowns {
		const entries = this.ctx.storage.kv.get<Cooldowns>("cooldowns") ?? {};
		const now = Date.now();
		for (const [id, entry] of Object.entries(entries)) {
			if (entry.until <= now) {
				delete entries[id];
			}
		}
		return entries;
	}

	pause(id: string, cooldown: Cooldown): Cooldowns {
		const entries = this.snapshot();
		if (cooldown.until > (entries[id]?.until ?? Date.now())) {
			entries[id] = cooldown;
			this.ctx.storage.kv.put("cooldowns", entries);
		}
		return entries;
	}
}

export async function fingerprint(key: string): Promise<string> {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export function cooldownFor(response: Response, quotaError: boolean): Cooldown | undefined {
	const now = Date.now();
	if (response.status === 401) {
		return { status: 503, until: now + 300_000 };
	}
	if (response.status !== 429 && !quotaError) {
		return undefined;
	}
	const retryAfter = response.headers.get("Retry-After")?.trim() ?? "";
	const retryAt = /^\d+$/u.test(retryAfter)
		? now + Number(retryAfter) * 1000
		: Date.parse(retryAfter);
	const resetAt = Number(response.headers.get("RateLimit-Reset")) * 1000;
	const until = [retryAt, resetAt].find((time) => Number.isSafeInteger(time) && time >= now);
	return { status: 429, until: until ?? now + 60_000 };
}
