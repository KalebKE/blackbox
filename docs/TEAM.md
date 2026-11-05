# Shared Blackbox

One self-hosted instance holds the team's PR history, assessments, and model and model-combination comparisons. Each Mac or Linux machine runs a connector. MCP provides context and queries; hooks and native usage collectors do the accounting.

## Deploy

Requirements: Docker Compose, a hostname with HTTPS, and a GitHub App installed on the repositories to collect. A single host uses SQLite WAL on a local Docker volume; do not share the volume across hosts or run multiple web replicas.

Create a GitHub App with:
- Callback URL: `https://YOUR_HOST/api/v1/team/auth/callback`.
- Webhook URL: `https://YOUR_HOST/api/v1/github/webhook`, with a generated webhook secret.
- Read repository permissions: Metadata, Contents, Pull requests, Issues, Checks, Commit statuses.
- Webhook subscriptions: Pull request, Check run, Check suite, Push, Issues.
- User authorization enabled; no organization-wide membership permission is required. Blackbox invitations are explicit.

Create `.env.team` locally (never commit credentials):

```dotenv
BLACKBOX_TEAM_URL=https://blackbox.example.com
BLACKBOX_TEAM_DOMAIN=blackbox.example.com
BLACKBOX_TEAM_ADMIN_GITHUB_ID=YOUR_NUMERIC_GITHUB_USER_ID
BLACKBOX_GITHUB_APP_ID=APP_ID
BLACKBOX_GITHUB_APP_CLIENT_ID=CLIENT_ID
BLACKBOX_GITHUB_APP_CLIENT_SECRET=CLIENT_SECRET
BLACKBOX_GITHUB_WEBHOOK_SECRET=WEBHOOK_SECRET
BLACKBOX_GITHUB_APP_PRIVATE_KEY_FILE=/absolute/host/path/github-app.pem
```

The numeric admin ID bootstraps only that account. Sign-in never grants access to the first arbitrary visitor. Make the private key readable by container UID 1000, without making it world-readable.

```sh
docker compose --env-file .env.team --profile tls up -d --build
```

If you already have an HTTPS reverse proxy, omit `--profile tls` and forward it to `127.0.0.1:4002`. Configure `BLACKBOX_TEAM_URL` to the external origin. Ports 4000 and 4001 remain unused.

Sign in, open Settings, add repositories, invite members, and select the assessor. The GitHub App must be installed before a repository can be added. Admins own shared settings; members see team results and their machines. Removing a repository stops collection and polling but preserves its existing history.

## Connect a developer machine

Build the installable artifact with `npm run pack:connector`, distribute the resulting `dist/blackbox-connector-*.tgz`, and install with Node 22+:

```sh
npm install -g /path/to/blackbox-connector-0.4.0.tgz
blackbox connect https://blackbox.example.com
```

Approve the named machine in the browser. Setup installs the existing fail-open Python 3 hooks, registers a local stdio MCP server with installed Claude/Codex clients, and starts launchd (macOS) or a user systemd service (Linux). It preserves unrelated hooks and existing MCP entries. Review the command's registration results if a client already had a Blackbox entry. Other MCP clients can run `blackbox mcp` over stdio.

Use `--no-service` for foreground/container use and `--no-browser` for a terminal without a desktop. On Linux, enable user lingering if collection should continue after logout. A machine only uploads registered team repositories. Unknown mappings remain local for retry. Collection doesn't require an open dashboard or MCP session.

```sh
blackbox collector status --json
blackbox collector run --once
blackbox collector retry
blackbox disconnect
```

`disconnect` stops uploads, removes the local credential, and revokes the machine on the server; local history and pending records remain. If the server is unreachable, it still disconnects locally and tells you to revoke the machine in team Settings. Changing connections archives the previous outbox rather than sending it to another team. Device credentials live in a mode-0600 connection file, not tool arguments or hook files. Pending records are durable. Lost acknowledgments are safe to replay. Rejected records remain inspectable in the local outbox; retry them after resolving the cause. The queue stops adding uploads at 512 MiB and reports the condition; native local records remain available.

## CI and custom harnesses

An admin creates a repository-scoped CI credential in Settings. Use a telemetry credential for usage. A separate verification credential can submit CI evidence to `/api/v1/deliveries/evidence` but cannot submit telemetry; keep that credential in a trusted verification step outside the coding agent environment. Put the telemetry credential in the CI secret store, set `BLACKBOX_TEAM_SERVER` and `BLACKBOX_TEAM_TOKEN`, and run `blackbox collector run --once` after the harness has written usage. Use a persistent connector directory if jobs need durable upload retries. For direct integrations, send authenticated records to `/api/v1/team/sync`, existing observation batches to `/api/v1/observations/batch`, or OTLP to `/v1/logs` and `/v1/traces`. Observations must identify a registered repository with `payload.github.repository_id`.

Sync accepts `{schema_version:"1.0",records:[...]}`. Records have a stable `id`, `repo` (`owner/name`), `kind`, and structured `payload`. Supported kinds: `usage`, `lifecycle`, `context`, `observation`, and admin-only historical records. See `src/lib/team/sync.ts` for the Zod contract. Each committed record returns `accepted`, `duplicate`, or `rejected`. IDs reused with different content are rejected. Usage corrections retain their original usage key and use a new enclosing record ID. Native counters merge monotonically; context revisions reject conflicting PR assignments.

Automatic attribution uses explicit session/PR links or unambiguous non-default GitHub branch evidence. Multiple PR matches remain unresolved. Branch or model-provided success is never verified-clean evidence.

MCP tools: `collection_status`, `link_task`, `link_pr`, and `compare_options`. Linking queues offline. Comparison returns ranked candidates with costs, success rates, and sample counts; an unreachable server returns an error rather than fabricated results.

## Historical import

Connect as an admin, register the selected repositories, then preview:

```sh
blackbox team import --repos owner/app,owner/api --json
blackbox team import --repos owner/app,owner/api --apply --json
```

Use `--source /path/to/blackbox.db` for another local history database. Preview reports PRs, assessments, native usage, known API-equivalent cost, unpriced records, and previously received record IDs. Apply resumes through the outbox and preserves dated rates, assessments, groups, and explicit PR links. Conflicting dated rates or partial cross-repository groups stop the affected import instead of changing their meaning. Existing local history stays read-only and historical contributors remain unknown unless already evidenced. Importing saved assessments does not call an assessor.

## Operate and back up

Check Settings → Machines for pending uploads, rejected records, and last contact. The server worker handles GitHub polling, resolution, assessment jobs, summary refresh, and daily dated pricing updates. Exact model pricing remains dated; run `blackbox rates --check --json` in the worker container and apply new rates with `blackbox rates --apply` when appropriate.

For a consistent backup, stop web and worker before copying the entire named `blackbox-data` volume (database, WAL files, configuration, and caches). Keep the GitHub private key and deployment secrets backed up separately. Restore into an empty volume while both services are stopped, then start them. To roll back code, restore a backup into a separate volume and point the previous image at that volume; never downgrade the only copy of a database.

Standalone mode remains the default. Merely installing the connector or updating the local application neither uploads history nor switches the existing dashboard into team mode.


## Other coding tools

Model-combination comparison is independent of the tool that produced usage. Claude Code and Codex use their native collectors. Aider and custom harnesses can emit the same metering contract through HTTP or `blackbox telemetry import --file batch.json --json`; the connected collector forwards linked records through its durable queue. This is a generic integration boundary, not an automatically installed Aider adapter. See [tool integrations](TOOL-INTEGRATIONS.md) for the payload and attribution rules. Declared workflows remain optional.
