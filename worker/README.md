# Lotus Wisdom - Cloudflare Worker

Remote MCP server deployment of Lotus Wisdom on Cloudflare Workers — a fully stateless Streamable HTTP endpoint (no Durable Objects, no long-lived streams). It serves MCP `2026-07-28` and the 2025-era revisions from the same URL.

## Deploy

```bash
bun run build:app
cd worker
bun install --frozen-lockfile
bun run deploy
```

Your server will be at `https://lotus-wisdom-mcp.<account>.workers.dev/mcp`.

Releases of this repository deploy from CI: pushing a version tag runs the same `bun run deploy` before the package is published, using the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets.

## Connect

Any MCP client supporting Streamable HTTP can connect directly to the `/mcp` URL (tool, prompt and resource replies are JSON, not SSE). For Claude clients:

```bash
# Claude Code
claude mcp add --transport http lotus-wisdom https://lotus-wisdom-mcp.<account>.workers.dev/mcp
```

claude.ai and Claude Desktop add it as a Connector using the same `/mcp` URL.

For clients that only support stdio, use `mcp-remote`:

```json
{
  "mcpServers": {
    "lotus-wisdom": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://lotus-wisdom-mcp.<account>.workers.dev/mcp"]
    }
  }
}
```

## Local dev

```bash
bun run dev
```

Server runs at `http://localhost:8787/mcp`.

Validate dependency updates locally (build the app from the repo root first):

```bash
bun install --frozen-lockfile
bun run typecheck
bun run build # Bundle only; does not deploy
bun run test  # Both protocol eras and the discovery documents, against a local Worker
bun audit
```

The worker depends only on `@modelcontextprotocol/server` (SDK v2) for MCP; it
no longer uses the `agents` SDK or the v1 `@modelcontextprotocol/sdk`. The
tests also use `@modelcontextprotocol/client`, so that a real client drives
each protocol era.

Cloudflare CLI builds the Worker with the project-local Wrangler bundler.

## Architecture

- **Stateless per request**: every POST `/mcp` builds a fresh SDK v2 `McpServer` from one factory — no session state is held on the server
- **Two protocol eras, one endpoint**:
  - `2026-07-28` has no handshake. Each request carries its protocol version in `_meta` and should name its client there, and `server/discover` reports what the server supports. The SDK's `createMcpHandler` serves these requests
  - `2025-11-25` and earlier open with `initialize`. A per-request `WebStandardStreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) serves these requests
  - `isLegacyRequest`, the SDK's own routing step, decides which leg a request goes to. `createMcpHandler` could serve the older clients itself, but it answers them over SSE, and Claude Desktop Connectors do not parse SSE replies to `resources/read`, which the ext-apps UI needs
- **JSON replies in both eras**: every request is answered with a single JSON body, except `subscriptions/listen` (next point). A small wrapper keeps the CORS headers, answers `OPTIONS` preflights (allowing the `Mcp-Method` and `Mcp-Name` headers that `2026-07-28` requires), and acknowledges `DELETE`
- **No change notifications**: the tool, prompt and resource lists are fixed per version, so the server advertises `listChanged: false`. A `2026-07-28` client that sends `subscriptions/listen` anyway gets the one SSE reply this server makes: an acknowledgement of an empty subscription, then the result, and the stream closes. Left at the SDK default, the client would hold that stream open for nothing
- **Cache hints**: `2026-07-28` list results, `resources/read` and `server/discover` are marked `cacheScope: "public"` with a one-hour `ttlMs`. They are the same for every caller and change only on deploy
- **Client-driven continuity**: journey continuity is carried by the optional `previousJourney` tool parameter rather than server-side sessions
- **Shared logic**: schemas, prompts, and domain logic are imported from `../../src/shared/*`, the same code the local stdio server runs
- **One tool**: `lotuswisdom`. The local server also has `lotuswisdom_summary`, which reports the journey it holds in memory; this server holds none
- **`GET /mcp` returns 405**: the server emits no server-initiated notifications, so there is no SSE stream to open
- **Branding**: the `initialize` response and every `2026-07-28` result carry the server icon and `websiteUrl` (from `SERVER_INFO`)
- **`/icon.png`** (also `/favicon.png`, `/favicon.ico`): serves the lotus logo as same-origin, edge-cached PNG bytes (falling back to a redirect only if the upstream asset is unavailable), so clients and favicon crawlers get a real image at a stable URL
- **Discovery** ([SEP-2127](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2127)):
  - `/.well-known/ai-catalog.json` is an [AI Catalog](https://github.com/Agent-Card/ai-catalog) (v0.9) with one entry, which points to the server card
  - `/mcp/server-card` is the MCP Server Card: identity, endpoint and supported protocol versions. It takes its identity from `server.json`, so it matches the MCP Registry entry. The versions are `2026-07-28` and the three 2025 revisions; the 2024 revisions predate Streamable HTTP, and this endpoint does not serve their HTTP+SSE transport. It lists no tools, prompts or capabilities; clients learn those from the live server
  - `/.well-known/mcp/server-card.json` serves the same card, for links made before the spec settled on a location
  - These documents, `/llms.txt` and `/robots.txt` send an `ETag` and answer `If-None-Match` with `304`
- **`/`**: a small HTML landing page with connect instructions, a `<link rel="icon">` and a `rel="ai-catalog"` link
- Public endpoint intended for remote MCP registries and clients

## Analytics

Usage telemetry via Cloudflare Analytics Engine. See [ANALYTICS.md](./ANALYTICS.md) for schema, queries, and implementation details.

## Free tier limits

- 100K Worker requests/day
- 10ms CPU per Worker request
- 100K Analytics Engine writes/day
- 10K Analytics Engine reads/day
- 90-day Analytics Engine retention

**Note**: Wall time should remain close to CPU time because `/mcp` no longer holds open SSE sessions.
