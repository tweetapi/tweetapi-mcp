# Deployment

TweetAPI MCP runs as a separate hosted service. Do not deploy it inside the dashboard app or the
core TweetAPI REST API app.

## Production Shape

- Public URL: `https://mcp.tweetapi.com/mcp`
- Transport: stateless Streamable HTTP
- Service command: `node dist/http-bin.js`
- Container port: `3100`
- Health check: `GET /healthz`
- MCP endpoint: `POST /mcp`
- Protected-resource metadata: `GET /.well-known/oauth-protected-resource/mcp`

Unauthenticated `/mcp` requests return an OAuth bearer challenge. Authenticated `GET /mcp` and
`DELETE /mcp` return method-not-allowed responses because v1 does not keep server sessions.

## Environment

```env
PORT=3100
TWEETAPI_API_BASE_URL=https://api.tweetapi.com
MCP_ALLOWED_HOSTS=mcp.tweetapi.com
MCP_MAX_BODY_BYTES=1048576
MCP_CLIENT_IP_HEADER=cf-connecting-ip
MCP_AUTH_ISSUER=https://tweetapi.com
MCP_RESOURCE=https://mcp.tweetapi.com/mcp
MCP_DASHBOARD_RESOLVE_URL=https://tweetapi.com/api/internal/mcp/resolve
MCP_DASHBOARD_INTERNAL_TOKEN=change_me
MCP_OAUTH_JWT_SECRET=change_me
MCP_AUTH_RESOLVE_TIMEOUT_MS=5000
MCP_LIVE_FETCH_TIMEOUT_MS=15000
MCP_DOCS_FETCH_TIMEOUT_MS=8000
```

Use placeholder values only in docs and examples. Do not put production API keys in this repo.

These request limits are optional. Each has a safe default, used when the setting is missing or
empty:

- `MCP_RATE_LIMIT_PER_MINUTE`: requests per client.
- `MCP_INVALID_AUTH_RATE_LIMIT_PER_MINUTE`: requests per client with missing or invalid auth.
- `MCP_ACCOUNT_RATE_LIMIT_PER_MINUTE`: requests per account, across all its connections.
- `MCP_ACCOUNT_RESERVED_REQUESTS_PER_MINUTE`: requests an account can still make when the shared
  limit is reached. The account limit always applies first, so keep this value below it.
- `MCP_GLOBAL_RATE_LIMIT_PER_MINUTE`: the shared limit for signed-in requests from all accounts.

## Container Deployment

Build the image from the `Dockerfile` and run it with:

```text
Port: 3100
Health check path: /healthz
```

Provide production environment variables at runtime from the host's secret settings. Do not bake
TweetAPI keys or customer API keys into the image.

`MCP_DASHBOARD_INTERNAL_TOKEN` and `MCP_OAUTH_JWT_SECRET` must match the dashboard deployment.
Rotate both through the dashboard and MCP service deploy environments, not source control.

## Reverse Proxy

Configure `mcp.tweetapi.com` to proxy HTTPS traffic to the MCP service port. Keep normal short HTTP
timeouts; tool calls forward one REST request and do not hold long server-side sessions.

Force plain HTTP requests for `mcp.tweetapi.com` to HTTPS at the fronting proxy or edge provider
with a permanent redirect (`301` or `308`). The Node MCP service is normally reached only after TLS
termination, so the redirect belongs at the proxy/edge layer.

The MCP service validates Host headers against `MCP_ALLOWED_HOSTS`, so include the public hostname
used by the reverse proxy.

The Node service limits requests per client and per account. `MCP_CLIENT_IP_HEADER` names the header
with the client address and defaults to `cf-connecting-ip`, which Cloudflare sets. Set it to `none`
when the service is not behind Cloudflare. The header is used only for request limits, never for
sign-in, and the service does not trust `X-Forwarded-For`. Only your own proxy should be able to set
the header named in `MCP_CLIENT_IP_HEADER`.

Also set a rate limit for `/mcp` at the edge, and make sure the proxy overwrites or strips any
incoming `X-Forwarded-For` header before proxying to this service.

In production, `TWEETAPI_API_BASE_URL` must be exactly `https://api.tweetapi.com`. Staging and local
tests may override it only outside `NODE_ENV=production`.

## Validation Before Deploy

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm run check:release
```

The release check runs a local hosted HTTP smoke test and does not call live TweetAPI APIs.

## Local Docker Test

```bash
docker build -t tweetapi-mcp .
docker run --rm -p 3100:3100 -e MCP_ALLOWED_HOSTS=localhost,127.0.0.1 tweetapi-mcp
curl http://localhost:3100/healthz
```
