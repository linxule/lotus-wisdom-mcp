// Maps a raw User-Agent string to a stable client label for analytics.
// Lives in the shared module so it is unit-testable independent of the Worker
// runtime. Add new clients here; see worker/ANALYTICS.md for the query to find
// unrecognized UAs.
export function parseClient(ua: string): string {
  const lower = ua.toLowerCase();
  if (lower === "claude-user") return "claude-ai";
  if (lower.startsWith("claude/") && lower.includes("cfnetwork"))
    return "claude-ios";
  if (lower.includes("claude-ai") || lower.includes("claude.ai"))
    return "claude-ai";
  if (lower.includes("claude-code") || lower.includes("claude code"))
    return "claude-code";
  if (lower.includes("cherrystudio")) return "cherrystudio";
  if (lower.includes("cursor")) return "cursor";
  if (lower.includes("gemini")) return "gemini";
  if (lower.includes("windsurf")) return "windsurf";
  if (lower.includes("cline")) return "cline";
  if (lower.includes("smithery")) return "smithery";
  if (lower.includes("mcp-remote")) return "mcp-remote";
  if (lower.includes("openai-mcp")) return "openai";
  if (lower.includes("go-http-client")) return "go-client";
  if (lower === "undici") return "undici";
  if (lower === "node") return "node";
  return "unknown";
}

const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// What a request says about its sender, for analytics. A 2026-07-28 request
// states its protocol revision in `params._meta` on every call and should name
// its client there too. Earlier revisions put the revision in the
// MCP-Protocol-Version header (some clients omit it) and the client's name
// only in `initialize`, which a stateless server cannot join to later tool
// calls. Nothing here checks the era: whatever the caller sent in those two
// places is stored as given, capped.
export function requestIdentity(
  params: unknown,
  headerVersion?: string | null,
): { protocolVersion: string; clientInfo: string } {
  const meta = isRecord(params) && isRecord(params._meta) ? params._meta : {};
  const claimed = meta[PROTOCOL_VERSION_KEY];
  const info = meta[CLIENT_INFO_KEY];
  const name = isRecord(info) && typeof info.name === "string" ? info.name : "";
  const version =
    isRecord(info) && typeof info.version === "string" ? info.version : "";
  return {
    protocolVersion: (typeof claimed === "string"
      ? claimed
      : (headerVersion ?? "")
    ).substring(0, 32),
    clientInfo: (name ? `${name}/${version}` : "").substring(0, 100),
  };
}
