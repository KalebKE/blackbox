import fs from "node:fs";
import { constants } from "node:buffer";

/**
 * Past V8's longest string (`buffer.constants.MAX_STRING_LENGTH`, ~512 MiB):
 * a file this size cannot be decoded into one string, which is what silently
 * dropped real 658 MB and 1.37 GB Codex rollouts.
 */
export const OVERSIZED_BYTES = constants.MAX_STRING_LENGTH + 16 * 1024 * 1024;

const FILLER_LINE_BYTES = 8 * 1024 * 1024;

/**
 * Write a line file larger than the longest string V8 can hold: `head` lines,
 * then filler lines, then `tail` lines. Filler lines are `fillerPrefix`
 * followed by a sparse hole (NUL bytes), so the file costs almost nothing on
 * disk and reads back fast. Every collector already skips a line that does
 * not parse, so the filler adds no rows — the `tail` lines prove the scan
 * reached the end of the file. Returns the file size.
 */
export function writeOversized(
  file: string,
  head: string[],
  tail: string[],
  opts: { fillerBytes?: number; fillerPrefix?: string } = {},
): number {
  const fillerBytes = opts.fillerBytes ?? OVERSIZED_BYTES;
  const prefix = opts.fillerPrefix ?? "";
  const fd = fs.openSync(file, "w");
  try {
    let at = 0;
    const write = (s: string): void => {
      const b = Buffer.from(s, "utf8");
      fs.writeSync(fd, b, 0, b.length, at);
      at += b.length;
    };
    write(head.map((l) => `${l}\n`).join(""));
    const end = at + fillerBytes;
    while (at < end) {
      const lineEnd = Math.min(at + FILLER_LINE_BYTES, end);
      if (prefix) write(prefix);
      at = Math.max(at, lineEnd - 1);
      write("\n");
    }
    write(tail.map((l) => `${l}\n`).join(""));
    return at;
  } finally {
    fs.closeSync(fd);
  }
}
