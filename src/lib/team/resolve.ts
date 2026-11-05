import { withTeam, teamRepos } from "./db";
import { installationToken, githubRequest } from "./github-app";
import { enqueue } from "../deliveries/ledger";
/** Resolve explicit non-default branch evidence; ambiguous or deleted branches remain unallocated. */
export async function resolveTeamUsage() {
  const pending = withTeam((db) => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS team_usage_context(source_key TEXT PRIMARY KEY,repo TEXT NOT NULL,branch TEXT NOT NULL)",
    );
    return db
      .prepare(
        "SELECT repo,branch FROM team_usage_context GROUP BY repo,branch LIMIT 50",
      )
      .all() as { repo: string; branch: string }[];
  });
  let linked = 0;
  for (const group of pending) {
    const repo = teamRepos().find((r) => r.name === group.repo);
    if (!repo) continue;
    try {
      const token = await installationToken(repo.installation_id),
        info = await githubRequest<{ default_branch: string }>(
          `/repos/${repo.name}`,
          token,
        );
      if (group.branch === info.default_branch) continue;
      const prs = await githubRequest<
        {
          number: number;
          head: { repo: { full_name: string } | null };
          closed_at: string | null;
          created_at: string;
        }[]
      >(
        `/repos/${repo.name}/pulls?state=all&head=${encodeURIComponent(repo.name.split("/")[0] + ":" + group.branch)}&per_page=100`,
        token,
      );
      const matches = prs.filter(
        (pr) =>
          pr.head.repo?.full_name.toLowerCase() === repo.name.toLowerCase(),
      );
      if (matches.length !== 1) continue;
      const pr = matches[0];
      withTeam((db) =>
        db.transaction(() => {
          const rows = db
            .prepare(
              "SELECT c.source_key,u.ts FROM team_usage_context c JOIN usage_events u ON u.dedup_key=c.source_key WHERE c.repo=? AND c.branch=?",
            )
            .all(repo.name, group.branch) as {
            source_key: string;
            ts: string;
          }[];
          for (const row of rows) {
            if (pr.closed_at && row.ts > pr.closed_at) continue;
            db.prepare(
              "INSERT OR IGNORE INTO delivery_links VALUES('usage-event',?,?)",
            ).run(row.source_key, `github:${repo.id}:${pr.number}`);
            db.prepare("DELETE FROM team_usage_context WHERE source_key=?").run(
              row.source_key,
            );
            linked++;
          }
          enqueue(db, `team-resolve:${repo.id}:${pr.number}`, "github-pr", {
            repo: repo.name,
            number: pr.number,
          });
        })(),
      );
    } catch {
      /* Retain for a subsequent GitHub poll. */
    }
  }
  return linked;
}
