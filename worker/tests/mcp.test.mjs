import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { unstable_dev } from "wrangler";

// One real Worker (workerd via wrangler) for the whole file. Every test talks
// to it over HTTP, so what is asserted is what a client receives on the wire.
const MODERN = "2026-07-28";
const UI_URI = "ui://lotuswisdom/journey.html";
const JSON_ACCEPT = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

let worker;
let base;

before(async () => {
  worker = await unstable_dev("src/index.ts", {
    config: "wrangler.config.ts",
    local: true,
    ip: "127.0.0.1",
    port: 0,
    persist: false,
    logLevel: "error",
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
  });
  base = `http://${worker.address}:${worker.port}`;
}, { timeout: 60_000 });

after(async () => {
  await worker?.stop();
});

// Connects an SDK client and records each HTTP exchange it makes, so a test
// can assert on raw responses as well as on what the client surfaces.
async function connect(clientOptions) {
  const exchanges = [];
  const recordingFetch = async (input, init) => {
    const request = new Request(input, init);
    const sent = request.method === "POST" ? await request.clone().json() : undefined;
    const response = await fetch(request);
    const contentType = response.headers.get("content-type") ?? "";
    const received = contentType.includes("json") ? await response.clone().json() : undefined;
    exchanges.push({
      http: request.method, method: sent?.method, status: response.status, contentType,
      result: received?.result, error: received?.error,
    });
    return response;
  };
  const client = new Client({ name: "worker-regression", version: "1.0.0" }, clientOptions);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { fetch: recordingFetch }));
  return { client, exchanges };
}

// A 2026-07-28 request built by hand, for the few cases the SDK client will
// not send on its own.
function modernRequest(method, params = {}) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...JSON_ACCEPT, "MCP-Protocol-Version": MODERN, "Mcp-Method": method },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "worker-regression", version: "1.0.0" },
        },
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function runJourney(client) {
  const call = async (args) => {
    const result = await client.callTool({ name: "lotuswisdom", arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent;
  };
  const begin = await call({ tag: "begin", content: "Starting an inquiry" });
  assert.equal(begin.status, "FRAMEWORK_RECEIVED");
  const step = await call({
    tag: "examine", content: "Considering alternatives", stepNumber: 2, totalSteps: 3, previousJourney: begin.journey,
  });
  assert.equal(step.journey, "begin → examine");
  const end = await call({
    tag: "meditate", content: "Ready to conclude", stepNumber: 3, totalSteps: 3,
    nextStepNeeded: false, previousJourney: step.journey,
  });
  assert.equal(end.status, "WISDOM_READY");
  assert.equal(end.journey, "begin → examine → meditate");
}

test("worker serves JSON MCP requests and reconstructs stateless journeys", { timeout: 60_000 }, async () => {
  let id = 0;
  async function rpc(method, params = {}, path = "/mcp") {
    const response = await worker.fetch(path, {
      method: "POST",
      headers: JSON_ACCEPT,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/json/);
    const message = await response.json();
    assert.equal(message.error, undefined, JSON.stringify(message));
    return message.result;
  }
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
  const llms = await worker.fetch("/llms.txt");
  assert.equal(llms.status, 200);
  assert.match(await llms.text(), /lotuswisdom/);
  const robots = await worker.fetch("/robots.txt");
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Allow: \//);
  const { tools } = await rpc("tools/list");
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["lotuswisdom"]);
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
  const invalid = await rpc("tools/call", { name: "lotuswisdom", arguments: { tag: "examine" } });
  assert.equal(invalid.isError, true);
  // This server keeps no journey, so it has no summary tool to offer.
  const gone = await worker.fetch("/mcp", {
    method: "POST",
    headers: JSON_ACCEPT,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "lotuswisdom_summary", arguments: {} } }),
  });
  assert.equal(gone.status, 200);
  assert.deepEqual((await gone.json()).error, { code: -32602, message: "Tool lotuswisdom_summary not found" });
  // The reply this leg exists for: Claude Desktop Connectors draw the journey
  // UI from resources/read and cannot parse it as SSE. rpc() holds it to JSON.
  const ui = await rpc("resources/read", { uri: UI_URI });
  assert.equal(ui.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.match(ui.contents[0].text, /<html[\s>]/i);
  // A 2025-era reply carries none of the 2026-07-28 result fields.
  const listed = await rpc("tools/list");
  for (const field of ["resultType", "ttlMs", "cacheScope"]) assert.equal(field in listed, false, field);
});

test("a 2026-07-28 client completes a journey with no handshake", { timeout: 60_000 }, async () => {
  const { client, exchanges } = await connect({ versionNegotiation: { mode: { pin: MODERN } } });
  try {
    assert.equal(client.getProtocolEra(), "modern");
    assert.equal(client.getServerVersion().name, "lotus-wisdom");
    assert.match(client.getInstructions(), /`lotuswisdom`/);
    assert.doesNotMatch(client.getInstructions(), /lotuswisdom_summary/);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ["lotuswisdom"]);
    assert.deepEqual((await client.listPrompts()).prompts.map(prompt => prompt.name).sort(), ["contemplate", "deep-inquiry"]);
    assert.deepEqual((await client.listResources()).resources.map(resource => resource.uri), [UI_URI]);
    const ui = await client.readResource({ uri: UI_URI });
    assert.equal(ui.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.match(ui.contents[0].text, /<html[\s>]/i);
    await runJourney(client);
    const invalid = await client.callTool({ name: "lotuswisdom", arguments: { tag: "examine" } });
    assert.equal(invalid.isError, true);

    // The same contract as the 2025-era leg: every reply here is one JSON body.
    assert.equal(exchanges.some(exchange => exchange.method === "initialize"), false);
    assert.ok(exchanges.length >= 8, `expected the whole session on the wire, saw ${exchanges.length}`);
    for (const exchange of exchanges) {
      assert.equal(exchange.http, "POST");
      assert.equal(exchange.status, 200, JSON.stringify(exchange));
      assert.match(exchange.contentType, /^application\/json/);
      assert.equal(exchange.result.resultType, "complete", exchange.method);
    }

    const discover = exchanges.find(exchange => exchange.method === "server/discover").result;
    assert.deepEqual(discover.supportedVersions, [MODERN]);
    // listChanged is false throughout: nothing invites a long-lived listen stream.
    assert.deepEqual(discover.capabilities, {
      tools: { listChanged: false },
      prompts: { listChanged: false },
      resources: { listChanged: false },
      extensions: { "io.modelcontextprotocol/ui": {} },
    });
    // The public surface is the same for every caller, and says so.
    for (const method of ["server/discover", "tools/list", "prompts/list", "resources/list", "resources/read"]) {
      const { result } = exchanges.find(exchange => exchange.method === method);
      assert.equal(result.ttlMs, 3_600_000, method);
      assert.equal(result.cacheScope, "public", method);
    }
    // No summary tool on this leg either.
    await assert.rejects(
      client.callTool({ name: "lotuswisdom_summary", arguments: {} }),
      /lotuswisdom_summary not found/,
    );
  } finally {
    await client.close();
  }
});

test("both protocol eras are served the same tools, prompts and resources", { timeout: 60_000 }, async () => {
  const legacy = await connect();
  const modern = await connect({ versionNegotiation: { mode: { pin: MODERN } } });
  try {
    assert.equal(legacy.client.getProtocolEra(), "legacy");
    assert.equal(modern.client.getProtocolEra(), "modern");
    assert.deepEqual(modern.client.getServerVersion(), legacy.client.getServerVersion());
    assert.equal(modern.client.getInstructions(), legacy.client.getInstructions());
    assert.deepEqual(modern.client.getServerCapabilities(), legacy.client.getServerCapabilities());
    assert.deepEqual((await modern.client.listTools()).tools, (await legacy.client.listTools()).tools);
    assert.deepEqual((await modern.client.listPrompts()).prompts, (await legacy.client.listPrompts()).prompts);
    assert.deepEqual((await modern.client.listResources()).resources, (await legacy.client.listResources()).resources);
    assert.deepEqual(
      (await modern.client.readResource({ uri: UI_URI })).contents,
      (await legacy.client.readResource({ uri: UI_URI })).contents,
    );
    await runJourney(legacy.client);
    // Selected by HTTP status, not by a parsed body: an SSE reply has no JSON
    // to parse and must fail here rather than drop out of the loop.
    const answered = legacy.exchanges.filter(exchange => exchange.http === "POST" && exchange.status === 200);
    assert.ok(answered.length >= 8, `expected the whole session on the wire, saw ${answered.length}`);
    for (const exchange of answered) {
      assert.match(exchange.contentType, /^application\/json/, exchange.method);
    }
  } finally {
    await legacy.client.close();
    await modern.client.close();
  }
});

test("a listen request ends at once and a browser may send the 2026-07-28 headers", { timeout: 30_000 }, async () => {
  // subscriptions/listen is the one reply the revision defines as a stream.
  // With no change notifications to offer, the server grants an empty
  // subscription and ends it. If the Worker held the stream open, reading the
  // body below would run into the request's 10-second abort.
  const listen = await modernRequest("subscriptions/listen", { notifications: { toolsListChanged: true } });
  assert.equal(listen.status, 200);
  assert.match(listen.headers.get("content-type"), /^text\/event-stream/);
  const frames = (await listen.text()).split("\n")
    .filter(line => line.startsWith("data: "))
    .map(line => JSON.parse(line.slice("data: ".length)));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].method, "notifications/subscriptions/acknowledged");
  assert.deepEqual(frames[0].params.notifications, {});
  assert.equal(frames[1].result.resultType, "complete");

  const preflight = await fetch(`${base}/mcp`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://client.example",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type, mcp-method, mcp-name, mcp-protocol-version",
    },
  });
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  const allowed = preflight.headers.get("access-control-allow-headers").toLowerCase().split(/,\s*/);
  for (const header of ["content-type", "mcp-method", "mcp-name", "mcp-protocol-version"]) {
    assert.ok(allowed.includes(header), `preflight must allow ${header}`);
  }

  // A revision this server does not serve is refused, not guessed at.
  const unsupported = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...JSON_ACCEPT, "MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "tools/list" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01", "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  assert.equal(unsupported.status, 400);
  const refusal = await unsupported.json();
  assert.equal(refusal.error.code, -32022);
  assert.deepEqual(refusal.error.data.supported, [MODERN]);
});

test("the server card matches the published schema and what the server does", { timeout: 60_000 }, async () => {
  const response = await fetch(`${base}/mcp/server-card`, { headers: { Accept: "application/mcp-server-card+json" } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/mcp-server-card\+json/);
  const card = await response.json();

  // tests/fixtures/server-card.schema.json is schema.json from
  // modelcontextprotocol/ext-server-card at 28db12c9 (2026-11-19).
  const schema = JSON.parse(await readFile(new URL("./fixtures/server-card.schema.json", import.meta.url), "utf8"));
  const validate = new AjvJsonSchemaValidator().getValidator({ ...schema, $ref: "#/$defs/ServerCard" });
  const verdict = validate(card);
  assert.equal(verdict.valid, true, verdict.errorMessage);
  assert.equal(validate({ ...card, $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json" }).valid, false);
  // The card describes how to reach the server, not what it offers. The schema
  // allows members it does not name, so the exact set is held here: nothing
  // else from server.json, and no tools, prompts or capabilities.
  assert.deepEqual(Object.keys(card).sort(), [
    "$schema", "description", "icons", "name", "remotes", "repository", "title", "version", "websiteUrl",
  ]);

  // Identity is the MCP Registry entry's.
  const registry = JSON.parse(await readFile(new URL("../../server.json", import.meta.url), "utf8"));
  for (const field of ["name", "title", "description", "version", "websiteUrl", "repository"]) {
    assert.deepEqual(card[field], registry[field], field);
  }
  assert.equal(card.remotes.length, 1);
  const [remote] = card.remotes;
  assert.equal(remote.type, "streamable-http");
  assert.equal(remote.url, registry.remotes[0].url);

  // The revisions offered are the ones whose transport is Streamable HTTP. The
  // SDK would negotiate 2024-11-05 too, but a client of that revision opens
  // with a GET for an event stream, and this endpoint answers that with 405.
  const discover = (await (await modernRequest("server/discover")).json()).result;
  const [newest, ...earlier] = remote.supportedProtocolVersions;
  assert.deepEqual([newest], discover.supportedVersions);
  assert.deepEqual(earlier, ["2025-11-25", "2025-06-18", "2025-03-26"]);
  // Each is really served: negotiated exactly, then used for a request.
  for (const protocolVersion of earlier) {
    const handshake = await (await fetch(`${base}/mcp`, {
      method: "POST",
      headers: JSON_ACCEPT,
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion, capabilities: {}, clientInfo: { name: "worker-regression", version: "1.0.0" } },
      }),
    })).json();
    assert.equal(handshake.result.protocolVersion, protocolVersion);
    assert.equal(handshake.result.serverInfo.version, card.version);
    const listed = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...JSON_ACCEPT, "MCP-Protocol-Version": protocolVersion },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(listed.status, 200, protocolVersion);
    assert.match(listed.headers.get("content-type"), /^application\/json/, protocolVersion);
    assert.deepEqual((await listed.json()).result.tools.map(tool => tool.name), ["lotuswisdom"], protocolVersion);
  }
  const identity = discover._meta["io.modelcontextprotocol/serverInfo"];
  assert.equal(identity.version, card.version);
  assert.equal(identity.title, card.title);
  // The card must use the registry's reverse-DNS name; the running server goes
  // by its last segment.
  assert.equal(card.name.split("/").at(-1), identity.name);
});

test("discovery starts at the AI Catalog and supports revalidation", { timeout: 30_000 }, async () => {
  const landing = await fetch(`${base}/`);
  assert.match(landing.headers.get("link"), /<\/\.well-known\/ai-catalog\.json>; rel="ai-catalog"/);
  assert.match(await landing.text(), /<link rel="ai-catalog"[^>]*href="\/\.well-known\/ai-catalog\.json"/);

  const response = await fetch(`${base}/.well-known/ai-catalog.json`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/ai-catalog\+json/);
  const catalog = await response.json();
  assert.equal(catalog.specVersion, "0.9");
  assert.equal(catalog.entries.length, 1);
  const [entry] = catalog.entries;
  assert.equal(entry.type, "application/mcp-server-card+json");
  assert.match(entry.identifier, /^urn:air:linxule\.com:[^:]+:mcp$/);

  // The entry points at the card: follow its path on this Worker.
  const cardUrl = new URL(entry.url);
  assert.equal(cardUrl.origin, "https://lotus-wisdom.linxule.com");
  const card = await fetch(`${base}${cardUrl.pathname}`);
  assert.equal(card.status, 200);
  const body = await card.text();
  assert.equal(JSON.parse(body).remotes[0].url + "/server-card", entry.url);
  // The path 0.10 used still answers with the same document.
  assert.equal(await (await fetch(`${base}/.well-known/mcp/server-card.json`)).text(), body);

  assert.equal(card.headers.get("cache-control"), "public, max-age=3600");
  assert.equal(card.headers.get("access-control-allow-origin"), "*");
  assert.match(card.headers.get("access-control-allow-headers"), /If-None-Match/);
  assert.match(card.headers.get("access-control-expose-headers"), /ETag/);
  const etag = card.headers.get("etag");
  assert.match(etag, /^"[0-9a-f]{32}"$/);
  for (const validator of [etag, `W/${etag}`, `"stale", ${etag}`, "*"]) {
    const unchanged = await fetch(`${base}${cardUrl.pathname}`, { headers: { "If-None-Match": validator } });
    assert.equal(unchanged.status, 304, validator);
    assert.equal(await unchanged.text(), "");
  }
  assert.equal((await fetch(`${base}${cardUrl.pathname}`, { headers: { "If-None-Match": '"stale"' } })).status, 200);
  const head = await fetch(`${base}${cardUrl.pathname}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("etag"), etag);
  assert.equal(await head.text(), "");
  const headUnchanged = await fetch(`${base}${cardUrl.pathname}`, { method: "HEAD", headers: { "If-None-Match": etag } });
  assert.equal(headUnchanged.status, 304);

  // Every discovery document revalidates, and a 304 repeats the validators a
  // cache needs to refresh the copy it holds.
  for (const path of [
    "/mcp/server-card", "/.well-known/mcp/server-card.json", "/.well-known/ai-catalog.json", "/llms.txt", "/robots.txt",
  ]) {
    const first = await fetch(`${base}${path}`);
    const tag = first.headers.get("etag");
    assert.match(tag, /^"[0-9a-f]{32}"$/, path);
    await first.arrayBuffer();
    const unchanged = await fetch(`${base}${path}`, { headers: { "If-None-Match": tag } });
    assert.equal(unchanged.status, 304, path);
    assert.equal(unchanged.headers.get("etag"), tag, path);
    assert.equal(unchanged.headers.get("cache-control"), "public, max-age=3600", path);
    assert.equal(unchanged.headers.get("access-control-allow-origin"), "*", path);
  }

  // Replies that are not the document do not borrow its media type or ETag.
  const refused = await fetch(`${base}${cardUrl.pathname}`, { method: "POST" });
  assert.equal(refused.status, 405);
  assert.equal(refused.headers.get("allow"), "GET, HEAD, OPTIONS");
  assert.match(refused.headers.get("content-type"), /^text\/plain/);
  assert.equal(refused.headers.get("etag"), null);
  const preflight = await fetch(`${base}${cardUrl.pathname}`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-methods"), /GET/);
  assert.match(preflight.headers.get("access-control-allow-headers"), /If-None-Match/);
  assert.equal(preflight.headers.get("content-type"), null);
});
