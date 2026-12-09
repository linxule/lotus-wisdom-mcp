import assert from "node:assert/strict";
import { test } from "node:test";
import { unstable_dev } from "wrangler";

test("worker serves JSON MCP requests and reconstructs stateless journeys", { timeout: 60_000 }, async () => {
  const worker = await unstable_dev("src/index.ts", {
    config: "wrangler.config.ts",
    local: true,
    ip: "127.0.0.1",
    port: 0,
    persist: false,
    logLevel: "error",
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
  });
  let id = 0;
  async function rpc(method, params = {}, path = "/mcp") {
    const response = await worker.fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/json/);
    const message = await response.json();
    assert.equal(message.error, undefined, JSON.stringify(message));
    return message.result;
  }
  try {
    for (const path of ["/mcp", "/mcp/"]) {
      const handshake = await rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "worker-regression", version: "1.0.0" },
      }, path);
      assert.equal(handshake.serverInfo.name, "lotus-wisdom");
      assert.equal(handshake.serverInfo.websiteUrl, "https://lotus-wisdom.linxule.com");
      assert.equal((await worker.fetch(path)).status, 405);
    }
    for (const cardPath of ["/.well-known/mcp/server-card.json", "/mcp/server-card"]) {
      const cardGet = await worker.fetch(cardPath);
      assert.equal(cardGet.status, 200);
      assert.match(cardGet.headers.get("content-type"), /application\/mcp-server-card\+json/);
      const card = await cardGet.json();
      assert.equal(card.name, "io.github.linxule/lotus-wisdom");
      assert.deepEqual(card.tools, ["lotuswisdom", "lotuswisdom_summary"]);
      assert.deepEqual(card.prompts, ["contemplate", "deep-inquiry"]);
      const cardHead = await worker.fetch(cardPath, { method: "HEAD" });
      assert.equal(cardHead.status, 200);
      assert.equal(await cardHead.text(), "");
    }
    const llms = await worker.fetch("/llms.txt");
    assert.equal(llms.status, 200);
    assert.match(await llms.text(), /lotuswisdom/);
    const robots = await worker.fetch("/robots.txt");
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /Allow: \//);
    const { tools } = await rpc("tools/list");
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["lotuswisdom", "lotuswisdom_summary"]);
    const { prompts } = await rpc("prompts/list");
    assert.deepEqual(
      prompts.map(prompt => [prompt.name, prompt.arguments.map(arg => arg.name)]).sort(),
      [["contemplate", ["question"]], ["deep-inquiry", ["topic"]]],
    );
    const contemplate = await rpc("prompts/get", { name: "contemplate", arguments: { question: "What is enough?" } });
    assert.match(contemplate.messages[0].content.text, /Question: What is enough\?/);
    const begin = await rpc("tools/call", {
      name: "lotuswisdom", arguments: { tag: "begin", content: "Starting an inquiry" },
    });
    assert.equal(begin.structuredContent.status, "FRAMEWORK_RECEIVED");
    assert.equal(begin.structuredContent.journey, "begin");
    assert.equal(JSON.parse(begin.content[0].text).journey, begin.structuredContent.journey);
    const step = await rpc("tools/call", {
      name: "lotuswisdom",
      arguments: { tag: "examine", content: "Considering alternatives", stepNumber: 2, totalSteps: 3, previousJourney: begin.structuredContent.journey },
    });
    assert.equal(step.structuredContent.journey, "begin → examine");
    const end = await rpc("tools/call", {
      name: "lotuswisdom",
      arguments: {
        tag: "meditate", content: "Ready to conclude", stepNumber: 3, totalSteps: 3,
        nextStepNeeded: false, previousJourney: step.structuredContent.journey,
      },
    });
    assert.equal(end.structuredContent.status, "WISDOM_READY");
    assert.equal(end.structuredContent.journey, "begin → examine → meditate");
    assert.equal(end.structuredContent.finalJourney, end.structuredContent.journey);
    const summary = await rpc("tools/call", {
      name: "lotuswisdom_summary", arguments: { previousJourney: end.structuredContent.journey },
    });
    assert.equal(summary.structuredContent.journeyLength, 3);
    const fresh = await rpc("tools/call", { name: "lotuswisdom_summary", arguments: {} });
    assert.equal(fresh.structuredContent.journeyLength, 0);
    const invalid = await rpc("tools/call", { name: "lotuswisdom", arguments: { tag: "examine" } });
    assert.equal(invalid.isError, true);
  } finally {
    await worker.stop();
  }
});
