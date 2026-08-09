import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import valid from "../../contracts/agent-loop-telemetry/v1/fixtures/batch-valid.json";
import AgentLoopsPage from "@/app/agent-loops/page";
import { ingestAgentLoopBatch } from "@/lib/agent-loop/ingest";
import { tmpDir } from "../helpers/tmp";

let tmp: { dir: string; cleanup: () => void };
let oldDb: string | undefined;

beforeEach(() => {
  tmp = tmpDir("agent-loops-page");
  oldDb = process.env.BLACKBOX_STORE_DB;
  process.env.BLACKBOX_STORE_DB = path.join(tmp.dir, "store.db");
});

afterEach(() => {
  if (oldDb === undefined) delete process.env.BLACKBOX_STORE_DB;
  else process.env.BLACKBOX_STORE_DB = oldDb;
  tmp.cleanup();
});

describe("agent loops dashboard", () => {
  it("renders generic evidence, execution ownership, and route audit data", async () => {
    expect(ingestAgentLoopBatch(valid)).toMatchObject({ accepted: 7 });
    const page = await AgentLoopsPage({ searchParams: Promise.resolve({ window: "all" }) });
    const html = renderToStaticMarkup(page);

    expect(html).toContain("Coverage &amp; data health");
    expect(html).toContain("Arm economics &amp; outcomes");
    expect(html).toContain("Execution &amp; final-owner drilldown");
    expect(html).toContain("Expensive failed episodes");
    expect(html).toContain("Recent route decision audit");
    expect(html).toContain("Transport / signal");
    expect(html).toContain("no OTLP transport health received yet");
    expect(html).toContain("10.0m");
    expect(html).toContain("gpt-5.6-sol");
    expect(html).toContain("claude-sonnet-4-6");
    expect(html).toContain("evt-wi-42-route");
    expect(html).toContain("candidate set");
  });
});
