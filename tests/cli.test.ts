import { expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client, type ClientOptions } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { VERSION } from "../src/shared/version";

// A 2025-era client opens with `initialize`. A 2026-07-28 client has no
// handshake: the SDK's asks `server/discover` of a short-lived sibling process,
// then sends its requests, each with a `_meta` envelope, on the session's own.
// The packaged CLI serves both.
const ERAS: [era: "legacy" | "modern", options: ClientOptions][] = [
  ["legacy", {}],
  ["modern", { versionNegotiation: { mode: { pin: "2026-07-28" } } }],
];

const cases = ["cli.js", "lotus-wisdom", "bundle.js"].flatMap((name) =>
  ERAS.map(([era, options]) => [name, era, options] as const),
);

it.each(cases)("starts the packaged CLI through %s for a %s client", async (name, era, options) => {
  const dir = await mkdtemp(join(tmpdir(), "lotus-cli-test-"));
  const entry = join(dir, name);
  const client = new Client({ name: "cli-regression", version: "1.0.0" }, options);
  try {
    // npm exposes cli.js through a .bin/lotus-wisdom symlink. Node preserves
    // that symlink name in argv[1], so testing cli.js alone misses the failure.
    const source = name === "bundle.js" ? "../dist/bundle.js" : "../cli.js";
    await symlink(fileURLToPath(new URL(source, import.meta.url)), entry);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      cwd: dir,
      stderr: "pipe",
    }));
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getServerVersion()?.version).toBe(VERSION);
    // Nothing in the lists changes while the server runs, and it says so.
    expect(client.getServerCapabilities()).toEqual({
      tools: { listChanged: false },
      prompts: { listChanged: false },
      resources: { listChanged: false },
      extensions: { "io.modelcontextprotocol/ui": {} },
    });
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([
      "lotuswisdom", "lotuswisdom_summary",
    ]);
    const summary = await client.callTool({ name: "lotuswisdom_summary", arguments: {} });
    expect(summary.isError).not.toBe(true);
    expect(summary.structuredContent?.journeyLength).toBe(0);
    // Nothing is held yet, and a journey string from the caller does not stand in for it.
    const told = await client.callTool({ name: "lotuswisdom_summary", arguments: { previousJourney: "begin → open" } });
    expect(told.structuredContent?.journeyLength).toBe(0);
    // One process serves one connection, so the journey accumulates in memory
    // even when the client does not pass previousJourney back.
    await client.callTool({ name: "lotuswisdom", arguments: { tag: "begin", content: "Begin" } });
    const step = await client.callTool({
      name: "lotuswisdom", arguments: { tag: "open", content: "Explore", stepNumber: 2 },
    });
    expect(step.structuredContent?.journey).toBe("begin → open");
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// The 2026-07-28 wire written by hand, for what the SDK client never sends on
// a session's own connection: `server/discover`, and a revision the server
// does not serve.
function speak() {
  // stderr is compared exactly below, so the runner's environment must not add
  // to it: LOTUS_DEBUG logs every step, and NODE_OPTIONS can make Node speak.
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/bundle.js", import.meta.url))], {
    env: { ...process.env, LOTUS_DEBUG: "", NODE_OPTIONS: "" },
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  let id = 0;
  return {
    stderr: () => stderr,
    kill: () => child.kill(),
    async ask(method: string, params: object = {}, revision = "2026-07-28") {
      child.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0", id: ++id, method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": revision,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "cli-regression", version: "1.0.0" },
          },
        },
      })}\n`);
      const reply = JSON.parse((await replies.next()).value);
      expect(reply.id).toBe(id);
      return reply;
    },
    // Closing stdin is how a host ends the session; the process must follow.
    async end() {
      child.stdin.end();
      const [code] = await once(child, "close");
      return code;
    },
  };
}

it("keeps one journey for a 2026-07-28 client that discovers on its own connection", async () => {
  const server = speak();
  try {
    const discover = await server.ask("server/discover");
    expect(discover.result.supportedVersions).toEqual(["2026-07-28"]);
    await server.ask("tools/call", { name: "lotuswisdom", arguments: { tag: "begin", content: "Begin" } });
    const step = await server.ask("tools/call", {
      name: "lotuswisdom", arguments: { tag: "open", content: "Explore", stepNumber: 2 },
    });
    expect(step.result.structuredContent.journey).toBe("begin → open");
    expect(await server.end()).toBe(0);
    // An ordinary session reports no errors.
    expect(server.stderr()).toBe(`Lotus Wisdom MCP Server v${VERSION} running\n`);
  } finally {
    server.kill();
  }
});

it("reports a request it refuses on stderr", async () => {
  const server = speak();
  try {
    const refused = await server.ask("tools/list", {}, "2099-01-01");
    expect(refused.error.code).toBe(-32022);
    await vi.waitFor(() => expect(server.stderr()).toMatch(/Lotus Wisdom MCP Server error:[^]*2099-01-01/));
  } finally {
    server.kill();
  }
});
