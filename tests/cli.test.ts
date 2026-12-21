import { expect, it } from "vitest";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, type ClientOptions } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { VERSION } from "../src/shared/version";

// A 2025-era client opens with `initialize`; a 2026-07-28 client opens with
// `server/discover` and no handshake. The packaged CLI serves both.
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
