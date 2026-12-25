import { fingerprint } from "./key-pool";

const sessionHeader = "Mcp-Session-Id";

export type Credential = Readonly<{ key: string; id: string }>;

export function configuredKeys(value: string | undefined): Array<string> {
	const entries = (value ?? "").split(",").map((entry) => entry.trim());
	return [...new Set(entries.filter(Boolean))];
}

// A session-specific routing tag avoids exposing the stored key fingerprint.
// Never fall back to the old array index after a key is rotated or removed.
function routeTag(id: string, session: string): Promise<string> {
	return fingerprint(JSON.stringify([id, session]));
}

export async function routeKeys(
	keys: ReadonlyArray<string>,
	headers: Headers,
): Promise<Array<Credential>> {
	const credentials = await Promise.all(
		keys.map(async (key) => ({ key, id: await fingerprint(key) })),
	);
	const session = headers.get(sessionHeader);
	if (session === null) {
		return credentials;
	}

	const separator = session.indexOf(".");
	if (separator <= 0 || separator === session.length - 1) {
		return [];
	}
	const tag = session.slice(0, separator);
	const original = session.slice(separator + 1);
	const matches = await Promise.all(
		credentials.map(async (credential) =>
			(await routeTag(credential.id, original)) === tag ? credential : undefined,
		),
	);
	const pinned = matches.find((credential) => credential !== undefined);
	if (!pinned) {
		return [];
	}
	headers.set(sessionHeader, original);
	return [pinned];
}

export async function bindSession(response: Response, credential: Credential): Promise<Response> {
	const original = response.headers.get(sessionHeader);
	if (!original) {
		return response;
	}
	const result = new Response(response.body, response);
	const tag = await routeTag(credential.id, original);
	result.headers.set(sessionHeader, `${tag}.${original}`);
	return result;
}
