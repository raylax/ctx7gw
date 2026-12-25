import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "ctx7gw",
		compatibilityDate: "2026-12-17",
		entrypoint,
		observability: { enabled: false },
		exports: {
			KeyPool: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			GATEWAY_TOKEN: bindings.secret(),
			CONTEXT7_API_KEYS: bindings.secret(),
		},
	},
});
