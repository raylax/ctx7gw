import {
	CallToolRequestSchema,
	CallToolResultSchema,
	InitializeRequestSchema,
	JSONRPCMessageSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/core";

const limit = 64 * 1024;
const quotaPattern =
	/\b(?:rate limited|rate limit exceeded|(?:monthly )?quota (?:has been )?exceeded|exceeded (?:your |the )?(?:monthly )?quota)\b/iu;

// Read only a bounded copy. The original bytes and all SSE streams stay untouched.
async function readMessage(message: Request | Response) {
	if (!message.body || Number(message.headers.get("Content-Length")) > limit) {
		return;
	}
	const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = message
		.clone()
		.body?.getReader();
	if (!reader) {
		return;
	}
	const decoder = new TextDecoder();
	let text = "";
	let size = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) {
				const data: unknown = JSON.parse(text + decoder.decode());
				return JSONRPCMessageSchema.safeParse(data).data;
			}
			size += chunk.value.byteLength;
			if (size > limit) {
				void reader.cancel().catch(() => {});
				return;
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
	} catch {
		return;
	}
}

type Payload =
	| { replayable: false; body: Request["body"] }
	| { replayable: true; body: ArrayBuffer | null };

export async function prepareRequest(request: Request, hasBackup: boolean): Promise<Payload> {
	if (!hasBackup || !(await canReplay(request))) {
		return { replayable: false, body: request.body };
	}
	return { replayable: true, body: request.body ? await request.arrayBuffer() : null };
}

async function canReplay(request: Request): Promise<boolean> {
	if (request.method === "GET") {
		return true;
	}
	if (request.method !== "POST" || request.headers.has("Content-Encoding")) {
		return false;
	}
	const message = await readMessage(request);
	if (!message || !("id" in message) || !("method" in message)) {
		return false;
	}
	if (message.method === "initialize") {
		return InitializeRequestSchema.safeParse(message).success;
	}
	if (message.method === "tools/list") {
		return ListToolsRequestSchema.safeParse(message).success;
	}
	const call = CallToolRequestSchema.safeParse(message);
	return call.success && ["resolve-library-id", "query-docs"].includes(call.data.params.name);
}

export async function isQuotaError(response: Response): Promise<boolean> {
	if (
		response.status !== 200 ||
		!response.headers.get("Content-Type")?.startsWith("application/json")
	) {
		return false;
	}
	const message = await readMessage(response);
	if (!message) {
		return false;
	}
	if ("error" in message) {
		return message.error.code === 429 || quotaPattern.test(message.error.message);
	}
	if (!("result" in message)) {
		return false;
	}
	const result = CallToolResultSchema.safeParse(message.result);
	return (
		result.success &&
		result.data.isError === true &&
		result.data.content.some((item) => item.type === "text" && quotaPattern.test(item.text))
	);
}
