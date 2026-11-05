import { cleanObservation } from "./observation-contract";
export { cleanObservation } from "./observation-contract";
import { hash } from "../deliveries/ledger";
import { ingestSync } from "./sync";
import { permittedRepos, type Principal, requireTeam } from "./auth";
import { readBody } from "../deliveries/http";

export function ingestTeamObservations(raws: unknown[], p: Principal) {
  const rejected: { event_id: string | null; code: string; message: string }[] =
      [],
    records = [];
  for (const raw of raws) {
    try {
      const obs = cleanObservation(raw),
        repo = permittedRepos(p).find(
          (r) => r.id === String(obs.payload.github?.repository_id),
        );
      if (!repo)
        throw new Error(
          "Observation must identify a permitted GitHub repository",
        );
      records.push({
        id: hash(obs),
        kind: "observation",
        repo: repo.name,
        payload: obs,
      });
    } catch (e) {
      rejected.push({
        event_id: null,
        code: "invalid_observation",
        message: e instanceof Error ? e.message : "Invalid observation",
      });
    }
  }
  const result = ingestSync({ schema_version: "1.0", records }, p);
  for (const r of result.results)
    if (r.status === "rejected")
      rejected.push({
        event_id: r.id,
        code: "invalid_observation",
        message: r.error ?? "Rejected",
      });
  return {
    schema_version: "1.0",
    accepted: result.results.filter((r) => r.status === "accepted").length,
    duplicates: result.results.filter((r) => r.status === "duplicate").length,
    rejected,
    rejected_count: rejected.length,
  };
}
export async function teamObservationHttp(req: Request) {
  try {
    const p = requireTeam(req, { device: true }),
      body = JSON.parse(await readBody(req, 8 * 1024 * 1024));
    if (
      body.schema_version !== "1.0" ||
      !Array.isArray(body.observations) ||
      body.observations.length > 500
    )
      return Response.json({ error: "Invalid batch" }, { status: 400 });
    return Response.json(ingestTeamObservations(body.observations, p), {
      status: 202,
    });
  } catch {
    return Response.json(
      { error: "Invalid observation request" },
      { status: 400 },
    );
  }
}
