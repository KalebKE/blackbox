import { handleOtlpHttp } from "@/lib/agent-loop/otlp";

export async function POST(req: Request): Promise<Response> {
  return handleOtlpHttp(req, "traces");
}
