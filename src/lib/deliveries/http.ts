/** Bound public request memory even when Content-Length is missing or false. */
export async function readBody(req: Request, limit: number): Promise<string> {
  if (Number(req.headers.get("content-length")) > limit) throw new Error("payload too large");
  if (!req.body) return "";
  const reader = req.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); throw new Error("payload too large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}
