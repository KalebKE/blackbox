import fs from "node:fs";
import { ingestAgentLoopBatch } from "../../lib/agent-loop/ingest";
import { argValue, printJson } from "../args";

const MAX_BYTES = 8 * 1024 * 1024;
async function readInput(file: string): Promise<string> {
  const stream = file === "-" ? process.stdin : fs.createReadStream(file);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of stream) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > MAX_BYTES)
      throw new Error(
        "Telemetry batch exceeds 8 MiB; split it into smaller batches",
      );
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
/** The same vendor-neutral boundary as HTTP; available offline without a running dashboard. */
export async function run(argv: string[]) {
  const file = argValue(argv, "--file");
  if (argv[0] !== "import" || !file)
    throw new Error("telemetry import --file batch.json|- [--json]");
  let payload: unknown;
  const text = await readInput(file);
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("Telemetry file must contain one JSON batch envelope");
  }
  const result = ingestAgentLoopBatch(payload);
  printJson(result);
  return result.rejected_count ? 1 : 0;
}
