defmodule Blackbox.FixtureDB do
  @moduledoc """
  Per-test SQLite fixture builder.

  The crew tests seed via `Crew.EventStore.append_event` + the projector — that
  machinery is NOT ported. Instead this creates a throwaway SQLite file and
  seeds it with direct SQL, applying the DDL for exactly the tables the ported
  queries read (authoritative CREATE TABLE statements copied from
  `Crew.Schema` + `Crew.UsageMeter.Store`):

    * `work_item_events`      — the append-only event log (queried everywhere)
    * `work_item_status`      — current-state projection
    * `work_item_visibility`  — operator visibility / probe classification
    * `node_executions`       — per-station execution trace
    * `usage_messages`        — native usage meter rows
    * `issue_attempt_summary` — per-issue counters

  Usage in a test:

      setup do
        path = Blackbox.FixtureDB.create!()
        prev = Application.get_env(:blackbox, :events_db_path)
        Application.put_env(:blackbox, :events_db_path, path)
        on_exit(fn -> Application.put_env(:blackbox, :events_db_path, prev) end)
        {:ok, db: path}
      end

  All inserts go through `Blackbox.Sqlite` (writable). The real events.db is
  never touched — the path lives under the test's tmp dir.
  """

  alias Blackbox.Sqlite

  @ddl [
    """
    CREATE TABLE IF NOT EXISTS work_item_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_item_id TEXT NOT NULL,
      repo_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      node_id TEXT,
      sha TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_wie_created_at ON work_item_events(created_at)",
    "CREATE INDEX IF NOT EXISTS idx_wie_type_created_at ON work_item_events(event_type, created_at)",
    """
    CREATE TABLE IF NOT EXISTS work_item_status (
      work_item_id TEXT PRIMARY KEY,
      repo_id TEXT NOT NULL,
      github_issue_id TEXT,
      current_node_id TEXT NOT NULL,
      artifacts_json TEXT,
      entered_node_at TEXT,
      last_event_id INTEGER,
      last_event_at TEXT,
      workspace_path TEXT,
      tmux_session_id TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS work_item_visibility (
      work_item_id TEXT PRIMARY KEY,
      repo_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'pipeline',
      operator_visible INTEGER NOT NULL DEFAULT 1,
      diagnostic_run_id TEXT,
      classified_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      completed_at TEXT,
      completion_status TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS node_executions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_item_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      session_id TEXT,
      model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      cost_usd REAL,
      elapsed_ms INTEGER,
      exit_status TEXT,
      quality_metrics_json TEXT,
      started_at TEXT,
      completed_at TEXT,
      agent_type TEXT
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS usage_messages (
      dedup_id TEXT PRIMARY KEY,
      day TEXT NOT NULL,
      ts INTEGER,
      cwd TEXT,
      lane TEXT NOT NULL,
      work_item_id TEXT,
      repo_id TEXT,
      node_id TEXT,
      model TEXT,
      vendor TEXT,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_creation_tokens INTEGER DEFAULT 0,
      cost_usd REAL DEFAULT 0
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS issue_attempt_summary (
      repo_id TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      attempts_total INTEGER NOT NULL DEFAULT 0,
      attempts_no_commits INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,
      blocked INTEGER NOT NULL DEFAULT 0,
      blocked_reason TEXT,
      last_unblocked_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (repo_id, issue_number)
    )
    """
  ]

  @doc """
  Create a fresh fixture DB in a unique tmp file, apply DDL, return its path.
  """
  @spec create!() :: String.t()
  def create! do
    path =
      Path.join(
        System.tmp_dir!(),
        "blackbox_fixture_#{System.unique_integer([:positive])}_#{:erlang.phash2(make_ref())}.db"
      )

    File.rm(path)
    File.rm(path <> "-wal")
    File.rm(path <> "-shm")

    {:ok, conn} = Sqlite.open(path)

    try do
      Enum.each(@ddl, &Sqlite.exec!(conn, &1))
    after
      Sqlite.close(conn)
    end

    path
  end

  @doc "Run `fun` against a writable connection to the fixture at `path`."
  @spec with_writable(String.t(), (Sqlite.conn() -> any())) :: any()
  def with_writable(path, fun) do
    {:ok, conn} = Sqlite.open(path)

    try do
      fun.(conn)
    after
      Sqlite.close(conn)
    end
  end

  # -------------------------------------------------------------------
  # Insert helpers (sensible defaults; override via the opts map/keyword)
  # -------------------------------------------------------------------

  @doc """
  Insert a `work_item_events` row. `payload` may be a map (JSON-encoded) or a
  raw JSON string. Defaults: repo_id "billfold", now-ish created_at.
  """
  def insert_event(path, opts) do
    o = Map.new(opts)
    payload = encode_payload(Map.get(o, :payload, %{}))

    with_writable(path, fn conn ->
      Sqlite.exec!(
        conn,
        """
        INSERT INTO work_item_events
          (work_item_id, repo_id, event_type, node_id, sha, payload_json, created_at)
        VALUES (?,?,?,?,?,?,?)
        """,
        [
          Map.get(o, :work_item_id, "wi1"),
          Map.get(o, :repo_id, "billfold"),
          Map.fetch!(o, :event_type),
          Map.get(o, :node_id),
          Map.get(o, :sha),
          payload,
          Map.get(o, :created_at, now_iso())
        ]
      )
    end)
  end

  @doc "Insert a `node_executions` row."
  def insert_node_execution(path, opts) do
    o = Map.new(opts)
    qm = Map.get(o, :quality_metrics_json)
    qm = if is_map(qm), do: Jason.encode!(qm), else: qm

    with_writable(path, fn conn ->
      Sqlite.exec!(
        conn,
        """
        INSERT INTO node_executions
          (work_item_id, node_id, session_id, model, input_tokens, output_tokens,
           cache_read_tokens, cost_usd, elapsed_ms, exit_status, quality_metrics_json,
           started_at, completed_at, agent_type)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        [
          Map.get(o, :work_item_id, "wi1"),
          Map.fetch!(o, :node_id),
          Map.get(o, :session_id),
          Map.get(o, :model),
          Map.get(o, :input_tokens, 0),
          Map.get(o, :output_tokens, 0),
          Map.get(o, :cache_read_tokens, 0),
          Map.get(o, :cost_usd, 0.0),
          Map.get(o, :elapsed_ms),
          Map.get(o, :exit_status, "pass"),
          qm,
          Map.get(o, :started_at, now_iso()),
          Map.get(o, :completed_at, now_iso()),
          Map.get(o, :agent_type)
        ]
      )
    end)
  end

  @doc "Insert a `usage_messages` row. Auto-derives vendor from model if absent."
  def insert_usage_message(path, opts) do
    o = Map.new(opts)
    model = Map.get(o, :model)
    vendor = Map.get(o, :vendor) || derive_vendor(model)

    with_writable(path, fn conn ->
      Sqlite.exec!(
        conn,
        """
        INSERT OR IGNORE INTO usage_messages
          (dedup_id, day, ts, cwd, lane, work_item_id, repo_id, node_id, model, vendor,
           input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        [
          Map.get(o, :dedup_id, "dedup-#{System.unique_integer([:positive])}"),
          Map.fetch!(o, :day),
          Map.get(o, :ts, 0),
          Map.get(o, :cwd),
          Map.get(o, :lane, "pipeline"),
          Map.get(o, :work_item_id),
          Map.get(o, :repo_id),
          Map.get(o, :node_id),
          model,
          vendor,
          Map.get(o, :input_tokens, 0),
          Map.get(o, :output_tokens, 0),
          Map.get(o, :cache_read_tokens, 0),
          Map.get(o, :cache_creation_tokens, 0),
          Map.get(o, :cost_usd, 0.0)
        ]
      )
    end)
  end

  @doc "Insert a `work_item_status` row."
  def insert_status(path, opts) do
    o = Map.new(opts)

    with_writable(path, fn conn ->
      Sqlite.exec!(
        conn,
        """
        INSERT OR REPLACE INTO work_item_status
          (work_item_id, repo_id, github_issue_id, current_node_id, artifacts_json,
           entered_node_at, last_event_id, last_event_at, workspace_path, tmux_session_id, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        """,
        [
          Map.fetch!(o, :work_item_id),
          Map.get(o, :repo_id, "billfold"),
          to_string_or_nil(Map.get(o, :github_issue_id)),
          Map.fetch!(o, :current_node_id),
          Map.get(o, :artifacts_json),
          Map.get(o, :entered_node_at, now_iso()),
          Map.get(o, :last_event_id),
          Map.get(o, :last_event_at, now_iso()),
          Map.get(o, :workspace_path),
          Map.get(o, :tmux_session_id),
          Map.get(o, :updated_at, now_iso())
        ]
      )
    end)
  end

  @doc "Insert a `work_item_visibility` row."
  def insert_visibility(path, opts) do
    o = Map.new(opts)

    with_writable(path, fn conn ->
      Sqlite.exec!(
        conn,
        """
        INSERT OR REPLACE INTO work_item_visibility
          (work_item_id, repo_id, kind, operator_visible)
        VALUES (?,?,?,?)
        """,
        [
          Map.fetch!(o, :work_item_id),
          Map.get(o, :repo_id, "billfold"),
          Map.get(o, :kind, "pipeline"),
          Map.get(o, :operator_visible, 1)
        ]
      )
    end)
  end

  # -------------------------------------------------------------------

  defp encode_payload(p) when is_binary(p), do: p
  defp encode_payload(p) when is_map(p), do: Jason.encode!(p)

  defp derive_vendor(nil), do: nil

  defp derive_vendor(model) when is_binary(model) do
    cond do
      String.starts_with?(model, "claude-") -> "claude"
      String.starts_with?(model, "gpt-") -> "codex"
      String.starts_with?(model, "o1-") -> "codex"
      String.starts_with?(model, "codex-") -> "codex"
      true -> nil
    end
  end

  defp to_string_or_nil(nil), do: nil
  defp to_string_or_nil(v), do: to_string(v)

  defp now_iso, do: DateTime.utc_now() |> DateTime.to_iso8601()
end
