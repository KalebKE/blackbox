import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { collectorStatus, teamFetch } from "../../lib/connector/state";
import { linkContext } from "../../lib/connector/collect";
export function makeMcpServer() {
  const server = new McpServer({ name: "blackbox", version: "0.4.0" });
  const output = (v: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(v) }],
  });
  const context = {
    source: z.string().min(1),
    session: z.string().min(1),
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  };
  server.registerTool(
    "collection_status",
    {
      description:
        "Check automatic telemetry collection and pending uploads. Does not expose credentials.",
      inputSchema: {},
    },
    async () => output(collectorStatus()),
  );
  server.registerTool(
    "link_task",
    {
      description:
        "Associate an explicit coding session with a ticket identifier and optional workflow identifier. Queues offline.",
      inputSchema: {
        ...context,
        task: z.string().min(1).max(500),
        workflow: z.string().max(500).optional(),
      },
    },
    async (input) => output(linkContext(input)),
  );
  server.registerTool(
    "link_pr",
    {
      description:
        "Associate an explicit coding session with a PR in a registered team repository. This does not mark a PR successful.",
      inputSchema: { ...context, pr: z.number().int().positive() },
    },
    async (input) => output(linkContext(input)),
  );
  server.registerTool(
    "compare_options",
    {
      description:
        "Rank models, model combinations, or explicitly declared workflows by cost per success within a task-size bucket, including success rates and sample sizes.",
      inputSchema: {
        work_units: z.number().nonnegative(),
        view: z.enum(["models", "combinations", "workflows"]).default("models"),
        success_target: z.number().min(0).max(100).optional(),
        min_outcomes: z.number().int().positive().optional(),
        repo: z.string().optional(),
      },
    },
    async (input) => {
      try {
        return output(
          await teamFetch(
            "compare?" +
              new URLSearchParams(
                Object.entries(input).map(([k, v]) => [k, String(v)]),
              ),
          ),
        );
      } catch (e) {
        return {
          isError: true,
          ...output({
            error: e instanceof Error ? e.message : "Team server unavailable",
          }),
        };
      }
    },
  );
  return server;
}
export async function run() {
  const server = makeMcpServer(),
    transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  await server.close();
  return 0;
}
