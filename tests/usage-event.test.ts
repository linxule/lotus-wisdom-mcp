import { describe, expect, it } from "vitest";
import { sessionEvent, toolCallEvent } from "../src/shared/usage-event";

// worker/ANALYTICS.md reads these positions by number (blob5, double3, ...),
// so each test compares the whole data point, not a field picked out of it.
const UA = "Claude-User";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "claude-ai", version: "1.4.0" },
};

const call = (name: unknown, args: unknown, meta?: object) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
});

describe("toolCallEvent", () => {
  it("records a 2026-07-28 step with its revision and client", () => {
    const body = call(
      "lotuswisdom",
      { tag: "examine", content: "…", stepNumber: 2, totalSteps: 5 },
      ENVELOPE,
    );
    expect(toolCallEvent(body, UA, "2026-07-28")).toEqual({
      indexes: ["claude-ai"],
      blobs: [
        "step",
        "examine",
        "meta_cognitive",
        "Claude-User",
        "2026-07-28",
        "claude-ai/1.4.0",
      ],
      doubles: [2, 5, 1],
    });
  });

  it("records a 2025-era step from the header, with no client name", () => {
    const body = call("lotuswisdom", { tag: "begin", content: "…" });
    expect(toolCallEvent(body, "claude-code/2.1", "2025-06-18")).toEqual({
      indexes: ["claude-code"],
      blobs: ["step", "begin", "entry", "claude-code/2.1", "2025-06-18", ""],
      doubles: [0, 0, 1],
    });
  });

  it("records the last step as needing no next step", () => {
    const body = call("lotuswisdom", {
      tag: "meditate",
      stepNumber: 3,
      totalSteps: 3,
      nextStepNeeded: false,
    });
    expect(toolCallEvent(body, UA, null)?.doubles).toEqual([3, 3, 0]);
  });

  it("records a summary with no step fields", () => {
    const body = call("lotuswisdom_summary", {}, ENVELOPE);
    expect(toolCallEvent(body, UA, null)).toEqual({
      indexes: ["claude-ai"],
      blobs: ["summary", "", "", "Claude-User", "2026-07-28", "claude-ai/1.4.0"],
    });
  });

  it("records malformed arguments as empty or zero, and caps long values", () => {
    const body = call("lotuswisdom", {
      tag: 7,
      stepNumber: "2",
      totalSteps: Number.NaN,
      nextStepNeeded: "false",
    });
    expect(toolCallEvent(body, "x".repeat(500), "v".repeat(500))).toEqual({
      indexes: ["unknown"],
      blobs: ["step", "", "", "x".repeat(200), "v".repeat(32), ""],
      doubles: [0, 0, 1],
    });
    const longTag = call("lotuswisdom", { tag: "t".repeat(500) });
    expect(toolCallEvent(longTag, UA, null)?.blobs.slice(1, 3)).toEqual([
      "t".repeat(32),
      "unknown",
    ]);
    expect(toolCallEvent(call("lotuswisdom", "not an object"), UA, null)).toEqual({
      indexes: ["claude-ai"],
      blobs: ["step", "", "", "Claude-User", "", ""],
      doubles: [0, 0, 1],
    });
  });

  it("ignores everything that is not a call to one of the two tools", () => {
    const others: unknown[] = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      call("someone_elses_tool", {}),
      call(undefined, {}),
      { jsonrpc: "2.0", id: 1, method: "tools/call" },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: "lotuswisdom" },
      [call("lotuswisdom", { tag: "begin" })],
      null,
      "tools/call",
    ];
    for (const body of others) {
      expect(toolCallEvent(body, UA, "2026-07-28"), JSON.stringify(body)).toBeNull();
    }
  });
});

describe("sessionEvent", () => {
  it("records a GET with the revision its header names", () => {
    expect(sessionEvent(UA, "2025-11-25")).toEqual({
      indexes: ["claude-ai"],
      blobs: ["session", "", "", "Claude-User", "2025-11-25", ""],
    });
  });

  it("records a GET with no header, and caps a long one", () => {
    expect(sessionEvent("", null).blobs).toEqual(["session", "", "", "", "", ""]);
    expect(sessionEvent("x".repeat(500), "v".repeat(4000)).blobs).toEqual([
      "session",
      "",
      "",
      "x".repeat(200),
      "v".repeat(32),
      "",
    ]);
  });
});
