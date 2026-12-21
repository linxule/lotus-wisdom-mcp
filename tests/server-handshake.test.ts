// Integration test crossing the transport <-> shared-module boundary: drives the
// real McpServer (from index.ts's createServer factory) over an in-memory
// transport and asserts the full handshake. The Worker builds its server from
// the same src/shared definitions, without the summary tool; its own surface is
// asserted in worker/tests/mcp.test.mjs.
import { describe, it, expect } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import createServer from "../index";

async function connect() {
  const server = createServer();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "handshake-test", version: "0.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return client;
}

describe("MCP handshake (in-memory)", () => {
  it("advertises serverInfo, instructions, and tool+prompt capabilities", async () => {
    const client = await connect();
    expect(client.getServerVersion()?.name).toBe("lotus-wisdom");
    // Run from source there is no built journey HTML, so no resource or UI
    // extension is advertised. The lists never change, and say so.
    expect(client.getServerCapabilities()).toEqual({
      tools: { listChanged: false },
      prompts: { listChanged: false },
    });
    // The stdio server keeps the journey, so its instructions offer the summary.
    expect(client.getInstructions() ?? "").toContain("`lotuswisdom_summary`");
  });

  it("lists both tools with read-only annotations and an output schema", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["lotuswisdom", "lotuswisdom_summary"]);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.outputSchema).toBeDefined();
    }
  });

  it("lists the contemplative prompts", async () => {
    const client = await connect();
    const { prompts } = await client.listPrompts();
    expect(
      prompts
        .map((p) => [p.name, (p.arguments ?? []).map((a) => a.name)])
        .sort(),
    ).toEqual([
      ["contemplate", ["question"]],
      ["deep-inquiry", ["topic"]],
    ]);
    const res = await client.getPrompt({
      name: "contemplate",
      arguments: { question: "What is enough?" },
    });
    const first = res.messages[0]?.content;
    expect(first?.type === "text" && first.text).toMatch(
      /Question: What is enough\?/,
    );
  });

  it("calls lotuswisdom begin -> FRAMEWORK_RECEIVED with flattened structuredContent", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "lotuswisdom",
      arguments: {
        tag: "begin",
        content: "x",
        stepNumber: 1,
        totalSteps: 3,
        nextStepNeeded: true,
      },
    });
    const sc = res.structuredContent as Record<string, unknown>;
    expect(sc.status).toBe("FRAMEWORK_RECEIVED");
    expect(sc.journey).toBe("begin");
    expect(sc.domainJourney).toBe("entry");
    expect(sc.stepNumber).toBe(1);
    expect(sc.totalSteps).toBe(3);
    // begin's nested framework must NOT ride along in structuredContent
    expect(sc.philosophy).toBeUndefined();
    expect(sc.domains).toBeUndefined();
  });

  it("returns an isError result for a call missing required content", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "lotuswisdom",
      arguments: {
        tag: "examine",
        stepNumber: 2,
        totalSteps: 3,
        nextStepNeeded: true,
      },
    });
    expect(res.isError).toBe(true);
  });
});
