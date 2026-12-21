import {
  McpServer,
  SUPPORTED_PROTOCOL_VERSIONS,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
} from "@modelcontextprotocol/server";
import journeyHtml from "../../app/dist/mcp-app.html";
import registryEntry from "../../server.json";

// Domain logic, tool/server metadata, and prompts are shared with the local
// stdio server (index.ts) via src/shared/* — single source of truth, no drift.
import {
  getWisdomDomain,
  processThought,
  parsePreviousJourney,
  summarizeJourney,
  structuredContentFor,
} from "../../src/shared/wisdom.js";
import {
  SERVER_INFO,
  serverOptions,
  PUBLIC_CACHE_TTL_SECONDS,
  WEBSITE_URL,
  RESOURCE_URI,
  EXT_APPS_MIME,
  LOTUS_TOOL_META,
  LOTUS_TOOL_NAME,
  LOTUS_TOOL_TITLE,
  LOTUS_DESCRIPTION,
  SUMMARY_TOOL_NAME,
  SUMMARY_TOOL_TITLE,
  SUMMARY_DESCRIPTION,
  READ_ONLY_ANNOTATIONS,
  lotusInputSchema,
  lotusOutputSchema,
  summaryInputSchema,
  summaryOutputSchema,
  ICON_URL,
} from "../../src/shared/tool-defs.js";
import { registerLotusPrompts } from "../../src/shared/prompts.js";
import {
  parseClient,
  requestIdentity,
} from "../../src/shared/parse-client.js";
import { VERSION } from "../../src/shared/version.js";

type Env = {
  ANALYTICS: AnalyticsEngineDataset;
};

// --- Analytics helpers ----------------------------------------------------

function track(
  env: Env,
  data: { blobs: string[]; doubles?: number[]; indexes: string[] },
) {
  try {
    env.ANALYTICS?.writeDataPoint(data);
  } catch {}
}

// v4 unified schema — three event types, all indexed on client
// blob1=event, blob2=tag, blob3=domain, blob4=raw_ua
// blob5=protocol_version, blob6=client_info (appended later; empty in older rows)
// double1=step_number, double2=total_steps, double3=next_needed (1=yes, 0=no)
function trackRequest(env: Env, ctx: ExecutionContext, request: Request) {
  const rawUA = request.headers.get("user-agent") ?? "";
  const client = parseClient(rawUA);
  const truncUA = rawUA.substring(0, 200);
  const headerVersion = request.headers.get("mcp-protocol-version");

  if (request.method === "GET") {
    // Session event: GET attempt (now returns 405, still tracked).
    track(env, {
      blobs: ["session", "", "", truncUA, headerVersion ?? "", ""],
      indexes: [client],
    });
    return;
  }

  if (request.method !== "POST") return; // skip DELETE etc.

  const cloned = request.clone();
  ctx.waitUntil(
    cloned
      .json()
      .then((body: any) => {
        if (body?.method !== "tools/call" || !body?.params?.name) return;

        const toolName = body.params.name;
        const args = body.params.arguments ?? {};
        const { protocolVersion, clientInfo } = requestIdentity(
          body.params,
          headerVersion,
        );

        if (toolName === LOTUS_TOOL_NAME) {
          const tag = args.tag ?? "";
          track(env, {
            blobs: [
              "step",
              tag,
              tag ? getWisdomDomain(tag) : "",
              truncUA,
              protocolVersion,
              clientInfo,
            ],
            doubles: [
              args.stepNumber ?? 0,
              args.totalSteps ?? 0,
              args.nextStepNeeded === false ? 0 : 1,
            ],
            indexes: [client],
          });
        } else if (toolName === SUMMARY_TOOL_NAME) {
          track(env, {
            blobs: ["summary", "", "", truncUA, protocolVersion, clientInfo],
            indexes: [client],
          });
        }
      })
      .catch(() => {}),
  );
}

// =============================================================================
// Server factory — fresh McpServer per request; journey state is client-driven
// via previousJourney (stateless).
// =============================================================================

function createWisdomServer(): McpServer {
  const server = new McpServer(SERVER_INFO, serverOptions({ ui: true }));

  // Ext-apps UI resource.
  server.registerResource(
    RESOURCE_URI,
    RESOURCE_URI,
    {
      mimeType: EXT_APPS_MIME,
      description: "Interactive visualization of the contemplative journey",
    },
    async () => ({
      contents: [
        { uri: RESOURCE_URI, mimeType: EXT_APPS_MIME, text: journeyHtml },
      ],
    }),
  );

  // Tool: lotuswisdom — stateless; processThought reconstructs from
  // previousJourney internally when no in-process state is supplied.
  server.registerTool(
    LOTUS_TOOL_NAME,
    {
      title: LOTUS_TOOL_TITLE,
      description: LOTUS_DESCRIPTION,
      inputSchema: lotusInputSchema,
      outputSchema: lotusOutputSchema,
      annotations: { title: LOTUS_TOOL_TITLE, ...READ_ONLY_ANNOTATIONS },
      _meta: LOTUS_TOOL_META,
    },
    async (input) => {
      try {
        const { result } = processThought(input, []);
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(result, null, 2) },
          ],
          structuredContent: structuredContentFor(result),
          _meta: LOTUS_TOOL_META,
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  status: "failed",
                  error:
                    error instanceof Error ? error.message : String(error),
                },
                null,
                2,
              ),
            },
          ],
          isError: true,
        };
      }
    },
  );

  // Tool: lotuswisdom_summary
  server.registerTool(
    SUMMARY_TOOL_NAME,
    {
      title: SUMMARY_TOOL_TITLE,
      description: SUMMARY_DESCRIPTION,
      inputSchema: summaryInputSchema,
      outputSchema: summaryOutputSchema,
      annotations: { title: SUMMARY_TOOL_TITLE, ...READ_ONLY_ANNOTATIONS },
    },
    async (input) => {
      const result = summarizeJourney(
        parsePreviousJourney(input.previousJourney),
      );
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
        structuredContent: result,
      };
    },
  );

  // MCP Prompts — guided contemplative-session entry points.
  registerLotusPrompts(server);

  return server;
}

// =============================================================================
// MCP request handler — stateless Streamable HTTP for both protocol eras
// =============================================================================

// The endpoint speaks two wire dialects from the one server factory above:
//
//   - 2026-07-28: no handshake. Each request carries its protocol version and
//     client identity in `_meta`, and `server/discover` advertises what the
//     server supports. Served by the SDK's createMcpHandler.
//   - 2025-11-25 and earlier: the `initialize` handshake. Served by a
//     per-request transport with enableJsonResponse, because Claude Desktop
//     Connectors need JSON to render the ext-apps UI from resources/read.
//
// createMcpHandler could serve the older clients itself, but its built-in leg
// answers them over SSE, so it runs with `legacy: "reject"` and those requests
// are routed around it. Both legs build a fresh server per request and reply
// with a single JSON body; journey continuity is the client's, through
// previousJourney.

const modernHandler = createMcpHandler(createWisdomServer, { legacy: "reject" });

async function handleLegacyRequest(request: Request): Promise<Response> {
  const server = createWisdomServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}

const MCP_CORS_PREFLIGHT_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  // Mcp-Method and Mcp-Name are required on 2026-07-28 requests; a browser
  // client's preflight fails without them and it falls back to the older era.
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  const allow = headers.get("Allow");
  if (response.status === 405 && allow && !allow.includes("OPTIONS"))
    headers.set("Allow", `${allow}, OPTIONS`);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "mcp-session-id");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleMcpRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS")
    return new Response(null, { headers: MCP_CORS_PREFLIGHT_HEADERS });
  // Ending a session is a 2025-era operation; there is none to end here.
  if (request.method === "DELETE") return withCors(new Response(null));
  try {
    // isLegacyRequest is createMcpHandler's own routing step exported as a
    // predicate, so the two legs cannot disagree about a request's era.
    const response = (await isLegacyRequest(request))
      ? await handleLegacyRequest(request)
      : await modernHandler.fetch(request);
    return withCors(response);
  } catch (error) {
    console.error("MCP handler error:", error);
    return withCors(
      Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        },
        { status: 500 },
      ),
    );
  }
}

// =============================================================================
// Worker fetch handler
// =============================================================================

const ICON_CACHE_TTL = 604800; // 7 days

const ROBOTS_TXT = `# Lotus Wisdom MCP — public contemplative reasoning server
User-agent: *
Allow: /
Content-Signal: search=yes, ai-input=yes, ai-train=yes
`;

function renderLlmsTxt(origin: string): string {
  return `# lotus-wisdom-mcp

> Contemplative reasoning MCP server grounded in the Lotus Sutra wisdom framework, with an interactive ext-apps journey visualization.

- Endpoint (Streamable HTTP, stateless, no sign-in): ${origin}/mcp
- Server Card (SEP-2127): ${origin}/mcp/server-card
- AI Catalog: ${origin}/.well-known/ai-catalog.json
- npm (stdio): npx -y lotus-wisdom-mcp
- Source: https://github.com/linxule/lotus-wisdom-mcp

## Tools
- \`${LOTUS_TOOL_NAME}\`: Structured contemplation across wisdom domains (\`begin\`, \`open\`, \`engage\`, \`express\`, \`examine\`, \`reflect\`, \`verify\`, \`refine\`, \`complete\`, \`recognize\`, \`transform\`, \`integrate\`, \`transcend\`, \`embody\`, \`upaya\`, \`expedient\`, \`direct\`, \`gradual\`, \`sudden\`, \`meditate\`). Pass \`previousJourney\` across steps on stateless clients.
- \`${SUMMARY_TOOL_NAME}\`: Summarize the contemplative journey so far.

## Prompts
- \`contemplate\` (arg: \`question\`)
- \`deep-inquiry\` (arg: \`topic\`)

## UI Resource
- \`${RESOURCE_URI}\` (${EXT_APPS_MIME})
`;
}

const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";

// The one revision the 2026 leg serves. The SDK exports the 2025-era list but
// no constant for this one; worker/tests holds it to what server/discover
// actually returns.
const MODERN_PROTOCOL_VERSION = "2026-07-28";

// MCP Server Card (SEP-2127): identity, endpoint and protocol versions. That is
// what a client needs before it connects; tools, prompts and capabilities are
// left out on purpose, because the spec has clients learn those at runtime.
// Identity is read from server.json so the card and the MCP Registry entry
// cannot describe two different servers.
const SERVER_CARD = {
  $schema:
    "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
  name: registryEntry.name,
  version: VERSION,
  description: registryEntry.description,
  title: registryEntry.title,
  websiteUrl: registryEntry.websiteUrl,
  repository: registryEntry.repository,
  icons: [
    { src: `${WEBSITE_URL}/icon.png`, mimeType: "image/png", sizes: ["512x512"] },
  ],
  remotes: registryEntry.remotes.map((remote) => ({
    ...remote,
    supportedProtocolVersions: [
      MODERN_PROTOCOL_VERSION,
      ...SUPPORTED_PROTOCOL_VERSIONS,
    ],
  })),
};

// The spec reserves `<streamable-http-url>/server-card` as the card's home.
const SERVER_CARD_URL = `${SERVER_CARD.remotes[0].url}/server-card`;

// AI Catalog (v0.9, the release candidate for 1.0): the site-wide index at
// /.well-known/ai-catalog.json that tells a client where the card is.
const AI_CATALOG = {
  specVersion: "0.9",
  entries: [
    {
      identifier: "urn:air:linxule.com:lotus-wisdom:mcp",
      type: SERVER_CARD_MEDIA_TYPE,
      url: SERVER_CARD_URL,
    },
  ],
};

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

async function etagFor(body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(body),
  );
  const hex = [...new Uint8Array(digest).slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `"${hex}"`;
}

// If-None-Match is a list; a cache in front of the Worker may have weakened
// the tag (W/"...") when it compressed the body.
function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || value.replace(/^W\//, "") === etag;
  });
}

async function readOnlyDiscovery(
  request: Request,
  body: string,
  contentType: string,
): Promise<Response> {
  const etag = await etagFor(body);
  const headers = {
    "content-type": contentType,
    "cache-control": `public, max-age=${PUBLIC_CACHE_TTL_SECONDS}`,
    etag,
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "access-control-allow-headers": "Content-Type, If-None-Match",
    "access-control-expose-headers": "ETag",
  };
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers });
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed", {
      status: 405,
      headers: { ...headers, Allow: "GET, HEAD, OPTIONS" },
    });
  if (matchesEtag(request.headers.get("if-none-match"), etag))
    return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    if (
      url.pathname === "/mcp/server-card" ||
      // Where 0.10 served the card, before the spec settled on a location.
      url.pathname === "/.well-known/mcp/server-card.json"
    ) {
      return readOnlyDiscovery(
        request,
        json(SERVER_CARD),
        `${SERVER_CARD_MEDIA_TYPE}; charset=utf-8`,
      );
    }

    if (url.pathname === "/.well-known/ai-catalog.json") {
      return readOnlyDiscovery(
        request,
        json(AI_CATALOG),
        "application/ai-catalog+json; charset=utf-8",
      );
    }

    if (url.pathname === "/llms.txt") {
      return readOnlyDiscovery(
        request,
        renderLlmsTxt(url.origin),
        "text/plain; charset=utf-8",
      );
    }

    if (url.pathname === "/robots.txt") {
      return readOnlyDiscovery(
        request,
        ROBOTS_TXT,
        "text/plain; charset=utf-8",
      );
    }

    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      trackRequest(env, ctx, request);

      if (request.method === "GET") {
        return new Response("SSE not supported", {
          status: 405,
          headers: { Allow: "POST, DELETE" },
        });
      }

      // A fresh server per request preserves client-driven, stateless journeys.
      // enableJsonResponse is required for Claude Desktop Connectors to render
      // the ext-apps UI (they don't parse SSE replies to resources/read).
      return handleMcpRequest(request);
    }

    // Serve the icon as same-origin bytes (edge-cached) so clients/crawlers get
    // a real image at a stable URL rather than a cross-origin redirect.
    if (
      url.pathname === "/icon.png" ||
      url.pathname === "/favicon.png" ||
      url.pathname === "/favicon.ico"
    ) {
      let upstream: Response | null = null;
      try {
        upstream = await fetch(ICON_URL, {
          cf: { cacheTtl: ICON_CACHE_TTL, cacheEverything: true },
          signal: AbortSignal.timeout(3000),
        } as RequestInit);
      } catch {
        upstream = null;
      }
      if (!upstream || !upstream.ok) {
        // Last resort: redirect to the canonical asset. The client's network
        // path to GitHub differs from the Worker's, so this can still resolve;
        // degrades to the pre-v0.8 redirect behavior.
        return Response.redirect(ICON_URL, 302);
      }
      return new Response(upstream.body, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": `public, max-age=${ICON_CACHE_TTL}`,
        },
      });
    }

    // Landing page (HTML so a favicon crawler finds the <link rel="icon">).
    if (url.pathname === "/" || url.pathname === "") {
      return new Response(
        `<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<title>Lotus Wisdom MCP</title>
<link rel="icon" type="image/png" href="/icon.png">
<link rel="ai-catalog" type="application/ai-catalog+json" href="/.well-known/ai-catalog.json">
</head><body style="font-family:system-ui;max-width:520px;margin:40px auto;color:#333">
<h1>Lotus Wisdom MCP Server v${VERSION}</h1>
<p>Contemplative reasoning with the Lotus Sutra wisdom framework.</p>
<h3>Connect</h3>
<ul>
<li><strong>claude.ai / Claude Desktop:</strong> Add as Connector: <code>${url.origin}/mcp</code></li>
<li><strong>Claude Code:</strong> <code>claude mcp add --transport http lotus-wisdom ${url.origin}/mcp</code></li>
<li><strong>npm:</strong> <code>npx -y lotus-wisdom-mcp</code></li>
</ul>
<p><a href="https://github.com/linxule/lotus-wisdom-mcp">Source on GitHub</a></p>
</body></html>`,
        {
          headers: {
            "content-type": "text/html; charset=utf-8",
            Link: '</llms.txt>; rel="llms-txt", </.well-known/ai-catalog.json>; rel="ai-catalog", </mcp/server-card>; rel="service-desc"',
          },
        },
      );
    }

    return new Response("Not found", { status: 404 });
  },
};
