import { expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeMcpServer } from "@/cli/commands/mcp";
import { setState } from "@/lib/connector/state";
it("exposes the four MCP tools, queues links offline, and reports unavailable comparisons honestly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blackbox-mcp-"));
  vi.stubEnv("BLACKBOX_CONNECTOR_DIR", dir);
  setState(
    "manifest",
    JSON.stringify({ repos: [{ id: "10", name: "acme/app" }], role: "member" }),
  );
  const server = makeMcpServer(),
    client = new Client({ name: "test", version: "1" }),
    [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);
    await client.connect(b);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      "collection_status",
      "link_task",
      "link_pr",
      "compare_options",
    ]);
    const linked = await client.callTool({
      name: "link_pr",
      arguments: {
        source: "codex",
        session: "session-1",
        repo: "acme/app",
        pr: 2,
      },
    });
    expect(linked.isError).not.toBe(true);
    const status = await client.callTool({
      name: "collection_status",
      arguments: {},
    });
    expect(JSON.stringify(status)).toContain("pending");
    const comparison = await client.callTool({
      name: "compare_options",
      arguments: { work_units: 3 },
    });
    expect(comparison.isError).toBe(true);
    expect(JSON.stringify(comparison)).toContain("connect");
  } finally {
    await client.close();
    await server.close();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
