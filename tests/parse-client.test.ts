import { describe, expect, it } from "vitest";
import { parseClient, requestIdentity } from "../src/shared/parse-client";

describe("parseClient", () => {
  it("matches exact-string clients", () => {
    expect(parseClient("claude-user")).toBe("claude-ai");
    expect(parseClient("undici")).toBe("undici");
    expect(parseClient("node")).toBe("node");
  });

  it("matches substring clients", () => {
    expect(parseClient("claude-code/1.2")).toBe("claude-code");
    expect(parseClient("Cursor/0.4")).toBe("cursor");
    expect(parseClient("node gemini-cli")).toBe("gemini");
    expect(parseClient("smithery-runner")).toBe("smithery");
    expect(parseClient("mcp-remote/0.1")).toBe("mcp-remote");
    expect(parseClient("Go-http-client/2.0")).toBe("go-client");
  });

  it("classifies the claude-ios cfnetwork User-Agent", () => {
    expect(parseClient("Claude/1.0 CFNetwork/1410 Darwin/22.6.0")).toBe(
      "claude-ios",
    );
  });

  it("returns unknown for unrecognized UA", () => {
    expect(parseClient("RandomBot/9")).toBe("unknown");
    expect(parseClient("")).toBe("unknown");
  });

  it("is case-insensitive", () => {
    expect(parseClient("CLAUDE-USER")).toBe("claude-ai");
    expect(parseClient("CURSOR")).toBe("cursor");
    expect(parseClient("GO-HTTP-CLIENT/1.1")).toBe("go-client");
    expect(parseClient("NODE")).toBe("node");
  });
});

describe("requestIdentity", () => {
  const envelope = (extra: Record<string, unknown> = {}) => ({
    name: "lotuswisdom",
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "claude-ai", version: "1.4.0" },
      ...extra,
    },
  });

  it("reads the revision and client from a 2026-07-28 request envelope", () => {
    expect(requestIdentity(envelope(), null)).toEqual({
      protocolVersion: "2026-07-28",
      clientInfo: "claude-ai/1.4.0",
    });
  });

  it("prefers the envelope's revision over the header", () => {
    expect(requestIdentity(envelope(), "2025-06-18").protocolVersion).toBe(
      "2026-07-28",
    );
  });

  it("falls back to the header for a 2025-era request, with no client", () => {
    expect(requestIdentity({ name: "lotuswisdom" }, "2025-06-18")).toEqual({
      protocolVersion: "2025-06-18",
      clientInfo: "",
    });
  });

  it("records nothing when a 2025-era client omits the header", () => {
    expect(requestIdentity({ name: "lotuswisdom" }, null)).toEqual({
      protocolVersion: "",
      clientInfo: "",
    });
    expect(requestIdentity(undefined)).toEqual({
      protocolVersion: "",
      clientInfo: "",
    });
  });

  it("ignores malformed caller-supplied values and caps long ones", () => {
    const odd = envelope({
      "io.modelcontextprotocol/protocolVersion": { nested: true },
      "io.modelcontextprotocol/clientInfo": { name: 42, version: "1" },
    });
    expect(requestIdentity(odd, null)).toEqual({
      protocolVersion: "",
      clientInfo: "",
    });
    const long = envelope({
      "io.modelcontextprotocol/clientInfo": { name: "x".repeat(300) },
    });
    expect(requestIdentity(long, null).clientInfo).toHaveLength(100);
    expect(requestIdentity({ _meta: [] }, "v".repeat(80)).protocolVersion).toHaveLength(32);
  });
});
