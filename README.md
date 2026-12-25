# ctx7gw

A self-hosted [Context7 MCP](https://context7.com/docs/resources/all-clients) gateway for Cloudflare Workers. Clients use one gateway token. The Worker distributes requests across your API keys and shares cooldowns through a Durable Object.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/raylax/ctx7gw)

After deployment, open the Cloudflare dashboard and add two secrets to your Worker before connecting a client.

- `GATEWAY_TOKEN` — a long, random token for client authentication
- `CONTEXT7_API_KEYS` — one or more comma-separated Context7 API keys with the same permissions

## Run locally

Use Node.js 24.11+ and pnpm 10.

```sh
pnpm install
cp .dev.vars.example .dev.vars
```

Set both secrets in `.dev.vars`.

```dotenv
GATEWAY_TOKEN=your-random-token
CONTEXT7_API_KEYS=key-a,key-b
```

Run `pnpm dev` to test locally. Keep `.dev.vars` private.

## Deploy from the CLI

```sh
pnpm exec cf login
pnpm run deploy --secrets-file .dev.vars
```

## Connect a client

Replace `ctx7gw.example.com` with your Worker hostname in either example.

### JSON

For clients that use `mcpServers`, copy the example below or open your Worker's root URL to get a template with your hostname. Replace `<YOUR_GATEWAY_TOKEN>` with your gateway token and keep the `Bearer ` prefix.

```json
{
	"mcpServers": {
		"context7": {
			"type": "http",
			"url": "https://ctx7gw.example.com/mcp",
			"headers": {
				"Authorization": "Bearer <YOUR_GATEWAY_TOKEN>"
			}
		}
	}
}
```

### Codex (TOML)

Set `GATEWAY_TOKEN` in the environment that starts Codex and add this to `~/.codex/config.toml`.

```toml
[mcp_servers.context7]
url = "https://ctx7gw.example.com/mcp"
bearer_token_env_var = "GATEWAY_TOKEN"
startup_timeout_sec = 30
```

## Failover

The gateway skips keys in cooldown and can retry read-only queries on another key. Established sessions stay on their original key. SSE streams pass through unchanged, so errors inside a stream do not trigger retries. Keys on the same plan may share a quota.

## License

[MIT](LICENSE)
