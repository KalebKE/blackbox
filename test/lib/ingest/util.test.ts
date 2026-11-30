import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { FileReadError, fileLines, lineBatches } from "@/lib/ingest/util";

let tmp: { dir: string; cleanup: () => void };

beforeEach(() => {
  tmp = tmpDir("ingest-util");
});

afterEach(() => tmp.cleanup());

function write(content: string): string {
  const p = path.join(tmp.dir, "f.jsonl");
  fs.writeFileSync(p, content);
  return p;
}

const size = (p: string): number => fs.statSync(p).size;

describe("fileLines", () => {
  // "é" and "🛰" are multi-byte: tiny chunks split them mid-character.
  const content = '{"a":"é"}\n\n{"b":"🛰🛰"}\n{"c":1}\npartial';

  it.each([1, 2, 3, 5, 7, 64])("chunk size %i yields the same lines with exact byte offsets", (chunkBytes) => {
    const p = write(content);
    const lines = [...fileLines(p, 0, size(p), { chunkBytes })];
    expect(lines.map((l) => l.text)).toEqual(['{"a":"é"}', "", '{"b":"🛰🛰"}', '{"c":1}']);
    const raw = fs.readFileSync(p);
    for (const l of lines) {
      expect(raw.subarray(l.start, l.end).toString("utf8")).toBe(`${l.text}\n`);
    }
  });

  it("leaves a trailing partial unless asked for the tail", () => {
    const p = write(content);
    const all = [...fileLines(p, 0, size(p), { chunkBytes: 4, tail: true })];
    expect(all.at(-1)).toEqual({ text: "partial", start: size(p) - 7, end: size(p) });
  });

  it("starts at an offset and stops at the given end", () => {
    const p = write(content);
    const start = Buffer.byteLength('{"a":"é"}\n\n');
    const end = start + Buffer.byteLength('{"b":"🛰🛰"}\n');
    expect([...fileLines(p, start, size(p) + 100, { chunkBytes: 3 })].map((l) => l.text)).toEqual([
      '{"b":"🛰🛰"}',
      '{"c":1}',
    ]);
    expect([...fileLines(p, start, end, { chunkBytes: 3 })].map((l) => l.text)).toEqual(['{"b":"🛰🛰"}']);
  });

  it("a read failure is a FileReadError naming the file", () => {
    const missing = path.join(tmp.dir, "gone.jsonl");
    let err: unknown;
    try {
      Array.from(fileLines(missing, 0, 10));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FileReadError);
    expect((err as FileReadError).file).toBe(missing);
    expect((err as FileReadError).missing).toBe(true);
  });
});

describe("lineBatches", () => {
  it("batches non-blank lines and commits offsets only past complete lines", () => {
    const p = write("aaaa\nbbbb\n\ncccc\ndd");
    const batches = [...lineBatches(p, 0, size(p), 6)];
    expect(batches).toEqual([
      { offset: 10, lines: ["aaaa", "bbbb"] },
      { offset: 16, lines: ["cccc"] },
    ]);
    // Resuming from the last committed offset re-reads nothing.
    expect([...lineBatches(p, 16, size(p), 6)]).toEqual([]);
  });
});
