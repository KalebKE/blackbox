import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { scan } from "@/lib/ingest/lmstudio";
import { countUsageEvents, withStore } from "@/lib/store";
import { clearCache } from "@/lib/tags";
import { clearModelAliasCache, normalizeModel } from "@/lib/model-aliases";

let tmp: { dir: string; cleanup: () => void };
let store: string;
let root: string;

beforeEach(() => {
  tmp = tmpDir("lmstudio");
  store = path.join(tmp.dir, "store.db");
  root = path.join(tmp.dir, "server-logs");
  fs.mkdirSync(path.join(root, "2026-07"), { recursive: true });
  clearCache();
  clearModelAliasCache();
});

afterEach(() => {
  tmp.cleanup();
  clearCache();
  clearModelAliasCache();
  process.env.BLACKBOX_REPOS = NO_REPOS;
});

const NO_REPOS = process.env.BLACKBOX_REPOS;

function prediction(id: string, prompt: number, completion: number, reasoning = 0): string {
  return [
    `[2026-07-23 09:21:48][INFO][gemma-4-31b-it] Generated prediction: {`,
    `  "id": "${id}",`,
    `  "object": "chat.completion",`,
    `  "created": 1784789876,`,
    `  "model": "gemma-4-31b-it",`,
    `  "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}}],`,
    `  "usage": {`,
    `    "prompt_tokens": ${prompt},`,
    `    "completion_tokens": ${completion},`,
    `    "total_tokens": ${prompt + completion},`,
    `    "completion_tokens_details": { "reasoning_tokens": ${reasoning} }`,
    `  }`,
    `}`,
  ].join("\n");
}

const noise = [
  "[2026-07-23 09:21:49][DEBUG] 5198.40.860.453 I slot print_timing: id  3 | task 1 | n_decoded = 382",
  "[2026-07-23 09:21:50][INFO][gemma-4-31b-it] Prompt processing progress: 78.6%",
].join("\n");

function writeLog(name: string, content: string): string {
  const p = path.join(root, "2026-07", name);
  fs.writeFileSync(p, content);
  return p;
}

describe("lmstudio scanner", () => {
  it("parses Generated prediction records amid debug noise; tags lmstudio", () => {
    writeLog(
      "2026-07-23.1.log",
      [noise, prediction("chatcmpl-aaa", 6074, 566), noise, prediction("chatcmpl-bbb", 100, 50, 10), noise].join(
        "\n",
      ) + "\n",
    );

    const summary = scan({ root, storePath: store });
    expect(summary).toMatchObject({ source: "lmstudio", count: 2 });

    withStore((db) => {
      const rows = db
        .prepare(
          "SELECT model, input_tokens AS i, output_tokens AS o, reasoning_tokens AS r, ts, dedup_key AS k FROM usage_events ORDER BY dedup_key",
        )
        .all() as Record<string, unknown>[];
      expect(rows[0]).toMatchObject({
        model: "gemma-4-31b-it",
        i: 6074,
        o: 566,
        r: 0,
        k: "lmstudio:chatcmpl-aaa",
      });
      // reasoning split out of completion tokens
      expect(rows[1]).toMatchObject({ i: 100, o: 40, r: 10 });
      expect(rows[0].ts).toBe(new Date(1784789876 * 1000).toISOString());

      const tags = (db.prepare("SELECT DISTINCT tag FROM usage_event_tags").all() as {
        tag: string;
      }[]).map((t) => t.tag);
      expect(tags).toEqual(["lmstudio"]);
    }, store);
  });

  it("incremental: rescan is a no-op; appended records ingest; dedup by id", () => {
    const p = writeLog("2026-07-23.1.log", prediction("chatcmpl-one", 10, 5) + "\n" + noise + "\n");
    expect(scan({ root, storePath: store }).count).toBe(1);
    expect(scan({ root, storePath: store }).count).toBe(0);

    fs.appendFileSync(p, prediction("chatcmpl-one", 10, 5) + "\n" + prediction("chatcmpl-two", 20, 8) + "\n" + noise + "\n");
    expect(scan({ root, storePath: store }).count).toBe(1);

    withStore((db) => expect(countUsageEvents(db)).toBe(2), store);
  });

  it("a record still streaming at EOF is left for the next scan", () => {
    const partial = prediction("chatcmpl-part", 30, 9).split("\n").slice(0, 8).join("\n");
    const p = writeLog("2026-07-23.1.log", noise + "\n" + partial + "\n");
    expect(scan({ root, storePath: store }).count).toBe(0);

    // The rest of the record (+ a following statement) arrives.
    const rest = prediction("chatcmpl-part", 30, 9).split("\n").slice(8).join("\n");
    fs.appendFileSync(p, rest + "\n" + noise + "\n");
    expect(scan({ root, storePath: store }).count).toBe(1);
  });

  it("normalizes deployment aliases and instance suffixes to one model", () => {
    const reposP = path.join(tmp.dir, "repos.yaml");
    fs.writeFileSync(reposP, "model_aliases:\n  '9b': qwen/qwen3.5-9b\n");
    process.env.BLACKBOX_REPOS = reposP;
    clearModelAliasCache();
    expect(normalizeModel("9b-1")).toBe("qwen/qwen3.5-9b");
    expect(normalizeModel("9b-test")).toBe("qwen/qwen3.5-9b");
    expect(normalizeModel("qwen3-14b-mlx:3")).toBe("qwen3-14b-mlx");
    expect(normalizeModel("qwen/qwen3.5-9b:7")).toBe("qwen/qwen3.5-9b");
    expect(normalizeModel("gemma-4-31b-it")).toBe("gemma-4-31b-it");
  });

  it("missing root is a zero-count scan", () => {
    expect(scan({ root: path.join(tmp.dir, "nope"), storePath: store }).count).toBe(0);
  });
});
