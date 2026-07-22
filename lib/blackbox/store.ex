defmodule Blackbox.Store do
  @moduledoc """
  Blackbox's OWN canonical database (`~/.blackbox/blackbox.db`, WAL).

  This is the ONLY database blackbox ever writes. It is distinct from
  `Blackbox.DB`, which is the strictly read-only boundary onto skeleton-crew's
  `events.db`. Do not blur the two: `Blackbox.DB` reads other systems' data;
  `Blackbox.Store` writes blackbox's own canonical tables.

  Schema is applied on open (`CREATE TABLE IF NOT EXISTS` + indexes, a
  `schema_version` pragma). Tables:

    * `usage_events`   — one row per billed message/turn from any source
    * `work_units`     — deliverables (merged WIs, etc.) with story points
    * `model_rates`    — per-model pricing, seeded from `priv/pricing.yaml`
    * `ingest_offsets` — resumable per-source scan cursors

  Path resolves `Application.get_env(:blackbox, :store_db_path)`, defaulting to
  `~/.blackbox/blackbox.db`. Tests inject a per-test tmp path.
  """

  alias Blackbox.Sqlite

  require Logger

  @schema_version 3

  @ddl [
    """
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT,
      source TEXT,
      lane TEXT,
      agent TEXT,
      model TEXT,
      session_id TEXT,
      project TEXT,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0,
      cost_usd_reported REAL,
      work_ref TEXT,
      raw_ref TEXT,
      dedup_key TEXT UNIQUE
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts)",
    "CREATE INDEX IF NOT EXISTS idx_usage_events_source_lane ON usage_events(source, lane)",
    "CREATE INDEX IF NOT EXISTS idx_usage_events_model ON usage_events(model)",
    """
    CREATE TABLE IF NOT EXISTS work_units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT,
      project TEXT,
      ref TEXT,
      title TEXT,
      points REAL,
      points_method TEXT CHECK (points_method IN ('explicit','label','estimated')),
      started_at TEXT,
      delivered_at TEXT,
      diff_stats_json TEXT,
      UNIQUE(source, ref)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_work_units_delivered_at ON work_units(delivered_at)",
    """
    CREATE TABLE IF NOT EXISTS model_rates (
      model TEXT PRIMARY KEY,
      input_per_m REAL,
      output_per_m REAL,
      cache_read_per_m REAL,
      cache_write_per_m REAL,
      effective_date TEXT,
      source TEXT
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS ingest_offsets (
      source TEXT,
      cursor_key TEXT,
      cursor_value TEXT,
      PRIMARY KEY (source, cursor_key)
    )
    """
  ]

  # Schema v2 (2026-07-21): user-controlled multi-tags replace the fixed lane
  # enum. `usage_events` gains a `cwd` column (added via ALTER in `migrate_v2/1`)
  # so tags are always re-derivable from the raw fact. Tags live in their own
  # join tables; `session_tags` records operator/hook/API tag registrations.
  @v2_ddl [
    """
    CREATE TABLE IF NOT EXISTS usage_event_tags (
      event_id INTEGER,
      tag TEXT,
      PRIMARY KEY (event_id, tag)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_usage_event_tags_tag ON usage_event_tags(tag, event_id)",
    """
    CREATE TABLE IF NOT EXISTS session_tags (
      source TEXT,
      session_id TEXT,
      tags_json TEXT,
      registered_at TEXT,
      PRIMARY KEY (source, session_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS work_unit_tags (
      work_unit_id INTEGER,
      tag TEXT,
      PRIMARY KEY (work_unit_id, tag)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_work_unit_tags_tag ON work_unit_tags(tag, work_unit_id)"
  ]

  # Schema v3 (2026-07-22): per-model discipline telemetry. `usage_events`
  # gains three nullable fact columns — `thinking_chars`/`thinking_turns`
  # (Claude thinking blocks) and `requested_effort` (codex turn_context) —
  # restamped on rescan via the ON CONFLICT upsert path. `session_behavior`
  # holds session-level tool-sequence signals (edits-without-prior-read) that
  # don't fit per-event rows.
  @v3_ddl [
    """
    CREATE TABLE IF NOT EXISTS session_behavior (
      source TEXT NOT NULL,
      session_id TEXT NOT NULL,
      model TEXT NOT NULL,
      last_ts TEXT,
      turns INTEGER DEFAULT 0,
      tool_calls INTEGER DEFAULT 0,
      edits_total INTEGER DEFAULT 0,
      edits_wo_read INTEGER DEFAULT 0,
      file TEXT,
      PRIMARY KEY (source, session_id, model)
    )
    """
  ]

  # -------------------------------------------------------------------
  # Path + connection
  # -------------------------------------------------------------------

  @doc "Resolve the canonical store path. Config-driven; defaults to ~/.blackbox/blackbox.db."
  @spec path() :: String.t()
  def path do
    Application.get_env(:blackbox, :store_db_path) || Path.expand("~/.blackbox/blackbox.db")
  end

  @doc """
  Open the store (creating it + parent dirs on first use), ensure schema,
  run `fun`, close. Uses the configured `path/0`.
  """
  @spec with_conn((Sqlite.conn() -> result)) :: result when result: term()
  def with_conn(fun) when is_function(fun, 1), do: with_conn(path(), fun)

  @doc "Same as `with_conn/1` but against an explicit path (tests)."
  @spec with_conn(String.t(), (Sqlite.conn() -> result)) :: result when result: term()
  def with_conn(db_path, fun) when is_binary(db_path) and is_function(fun, 1) do
    {:ok, conn} = Sqlite.open(db_path)

    try do
      ensure_schema(conn)
      fun.(conn)
    after
      Sqlite.close(conn)
    end
  end

  @doc "Apply base DDL, run pending migrations, stamp schema_version (idempotent)."
  @spec ensure_schema(Sqlite.conn()) :: :ok
  def ensure_schema(conn) do
    Enum.each(@ddl, &Sqlite.exec!(conn, &1))
    migrate(conn)
    :ok
  end

  # Version-gated migrations. A fresh db reports user_version 0; a v1 db (built
  # by the previous schema) reports 1. Either way we bring it to @schema_version.
  defp migrate(conn) do
    v = schema_version(conn)
    if v < 2, do: migrate_v2(conn)
    if v < 3, do: migrate_v3(conn)
    if v < @schema_version, do: Sqlite.exec!(conn, "PRAGMA user_version = #{@schema_version}")
    :ok
  end

  # v1 → v2: add the re-derivable `cwd` fact, the tag join tables, and backfill
  # tags from the (now-dead) lane column so per-tag totals equal per-lane totals.
  defp migrate_v2(conn) do
    unless column_exists?(conn, "usage_events", "cwd") do
      Sqlite.exec!(conn, "ALTER TABLE usage_events ADD COLUMN cwd TEXT")
    end

    Enum.each(@v2_ddl, &Sqlite.exec!(conn, &1))

    # Backfill event tags from lane: pipeline→skeleton-crew, oversight→oversight,
    # interactive→interactive (any other lane keeps its own value as the tag).
    Sqlite.exec!(conn, """
    INSERT OR IGNORE INTO usage_event_tags (event_id, tag)
    SELECT id,
      CASE lane
        WHEN 'pipeline' THEN 'skeleton-crew'
        WHEN 'oversight' THEN 'oversight'
        WHEN 'interactive' THEN 'interactive'
        ELSE lane
      END
    FROM usage_events
    WHERE lane IS NOT NULL AND lane != ''
    """)

    # Existing work_units (all source='skeleton-crew') → tag = their source.
    Sqlite.exec!(conn, """
    INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag)
    SELECT id, source FROM work_units WHERE source IS NOT NULL AND source != ''
    """)

    :ok
  end

  # v2 → v3: discipline telemetry columns + the session_behavior table.
  defp migrate_v3(conn) do
    for col <- ["thinking_chars INTEGER", "thinking_turns INTEGER", "requested_effort TEXT"] do
      [name, _type] = String.split(col, " ")

      unless column_exists?(conn, "usage_events", name) do
        Sqlite.exec!(conn, "ALTER TABLE usage_events ADD COLUMN #{col}")
      end
    end

    Enum.each(@v3_ddl, &Sqlite.exec!(conn, &1))
    :ok
  end

  defp column_exists?(conn, table, col) do
    conn
    |> Sqlite.query!("PRAGMA table_info(#{table})")
    |> Enum.any?(fn [_cid, name | _] -> name == col end)
  end

  @doc "Current schema version pragma value."
  @spec schema_version(Sqlite.conn()) :: integer()
  def schema_version(conn) do
    case Sqlite.scalar!(conn, "PRAGMA user_version") do
      n when is_integer(n) -> n
      _ -> 0
    end
  end

  # -------------------------------------------------------------------
  # usage_events
  # -------------------------------------------------------------------

  @usage_cols ~w(ts source lane agent model session_id project input_tokens
    output_tokens cache_read_tokens cache_write_tokens reasoning_tokens
    cost_usd_reported work_ref raw_ref cwd thinking_chars thinking_turns
    requested_effort dedup_key)a

  @doc """
  Insert usage events (list of maps). Idempotent on `dedup_key`: a duplicate is
  never inserted again, but its v3 telemetry columns (`thinking_chars`,
  `thinking_turns`, `requested_effort`) ARE restamped via
  `ON CONFLICT DO UPDATE ... COALESCE(excluded.x, x)` — so a `--full` rescan
  backfills history's new columns without duplicating rows, and a rescan
  lacking a value never clobbers one already stored. Returns the number of
  rows NEWLY inserted (conflict-updates don't count).

  A row may carry a `:tags` list; the tags are written to `usage_event_tags`
  for the newly-inserted event id (skipped when the row was a dedup
  conflict-update, so a re-scan never re-tags — retag is the deliberate
  re-derivation path).
  """
  @spec insert_usage_events(Sqlite.conn(), [map()]) :: non_neg_integer()
  def insert_usage_events(_conn, []), do: 0

  def insert_usage_events(conn, rows) when is_list(rows) do
    Enum.reduce(rows, 0, fn row, acc ->
      vals = Enum.map(@usage_cols, fn c -> Map.get(row, c) end)

      # New-row detection: `changes()` reports 1 for both a fresh INSERT and
      # the DO UPDATE branch, and `last_insert_rowid()` is global across ALL
      # tables (an offsets/behavior insert can coincide with the next event
      # id), so neither distinguishes reliably. An explicit dedup_key existence
      # check does — it's an indexed unique lookup, cheap per row.
      existing =
        Sqlite.scalar!(conn, "SELECT id FROM usage_events WHERE dedup_key = ?", [
          Map.get(row, :dedup_key)
        ])

      Sqlite.exec!(
        conn,
        """
        INSERT INTO usage_events
          (ts, source, lane, agent, model, session_id, project, input_tokens,
           output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
           cost_usd_reported, work_ref, raw_ref, cwd, thinking_chars,
           thinking_turns, requested_effort, dedup_key)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(dedup_key) DO UPDATE SET
          thinking_chars = COALESCE(excluded.thinking_chars, thinking_chars),
          thinking_turns = COALESCE(excluded.thinking_turns, thinking_turns),
          requested_effort = COALESCE(excluded.requested_effort, requested_effort)
        """,
        vals
      )

      if is_nil(existing) do
        id = Sqlite.scalar!(conn, "SELECT last_insert_rowid()")
        insert_event_tags(conn, id, Map.get(row, :tags))
        acc + 1
      else
        acc
      end
    end)
  end

  @doc """
  Upsert session-level behavioral signals keyed on `(source, session_id,
  model)`. Counts are full replacements (the behavior pass re-parses the whole
  session file, so each upsert carries the complete tally).
  """
  @spec upsert_session_behavior(Sqlite.conn(), map()) :: :ok
  def upsert_session_behavior(conn, b) when is_map(b) do
    Sqlite.exec!(
      conn,
      """
      INSERT INTO session_behavior
        (source, session_id, model, last_ts, turns, tool_calls, edits_total,
         edits_wo_read, file)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source, session_id, model) DO UPDATE SET
        last_ts = excluded.last_ts,
        turns = excluded.turns,
        tool_calls = excluded.tool_calls,
        edits_total = excluded.edits_total,
        edits_wo_read = excluded.edits_wo_read,
        file = excluded.file
      """,
      [
        Map.get(b, :source),
        Map.get(b, :session_id),
        Map.get(b, :model),
        Map.get(b, :last_ts),
        Map.get(b, :turns, 0),
        Map.get(b, :tool_calls, 0),
        Map.get(b, :edits_total, 0),
        Map.get(b, :edits_wo_read, 0),
        Map.get(b, :file)
      ]
    )

    :ok
  end

  @doc "Insert tag rows for an event id (idempotent). `nil`/`[]` is a no-op."
  @spec insert_event_tags(Sqlite.conn(), integer(), [String.t()] | nil) :: :ok
  def insert_event_tags(_conn, _id, nil), do: :ok
  def insert_event_tags(_conn, _id, []), do: :ok

  def insert_event_tags(conn, id, tags) when is_list(tags) do
    Enum.each(tags, fn tag ->
      Sqlite.exec!(
        conn,
        "INSERT OR IGNORE INTO usage_event_tags (event_id, tag) VALUES (?,?)",
        [id, tag]
      )
    end)
  end

  @doc "Total usage_events rows."
  @spec count_usage_events(Sqlite.conn()) :: non_neg_integer()
  def count_usage_events(conn) do
    Sqlite.scalar!(conn, "SELECT COUNT(*) FROM usage_events") || 0
  end

  # -------------------------------------------------------------------
  # work_units
  # -------------------------------------------------------------------

  @doc """
  Upsert a work unit keyed on `(source, ref)`. `INSERT OR REPLACE` so a rescan
  refreshes points/diff stats. Returns `:ok`.

  A `:tags` list (defaults to none) is written to `work_unit_tags` for the
  upserted row. Because `INSERT OR REPLACE` mints a fresh autoincrement id, any
  prior tag rows for the old id become inert orphans (never re-matched, since
  ids are monotonic); `mix blackbox.retag` rebuilds the table cleanly.
  """
  @spec upsert_work_unit(Sqlite.conn(), map()) :: :ok
  def upsert_work_unit(conn, u) when is_map(u) do
    diff =
      case Map.get(u, :diff_stats_json) do
        nil -> nil
        s when is_binary(s) -> s
        other -> Jason.encode!(other)
      end

    Sqlite.exec!(
      conn,
      """
      INSERT OR REPLACE INTO work_units
        (source, project, ref, title, points, points_method, started_at,
         delivered_at, diff_stats_json)
      VALUES (?,?,?,?,?,?,?,?,?)
      """,
      [
        Map.get(u, :source),
        Map.get(u, :project),
        Map.get(u, :ref),
        Map.get(u, :title),
        Map.get(u, :points),
        Map.get(u, :points_method),
        Map.get(u, :started_at),
        Map.get(u, :delivered_at),
        diff
      ]
    )

    case Map.get(u, :tags) do
      tags when is_list(tags) and tags != [] ->
        id =
          Sqlite.scalar!(
            conn,
            "SELECT id FROM work_units WHERE source = ? AND ref = ?",
            [Map.get(u, :source), Map.get(u, :ref)]
          )

        Enum.each(tags, fn tag ->
          Sqlite.exec!(
            conn,
            "INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag) VALUES (?,?)",
            [id, tag]
          )
        end)

      _ ->
        :ok
    end

    :ok
  end

  @doc "Total work_units rows."
  @spec count_work_units(Sqlite.conn()) :: non_neg_integer()
  def count_work_units(conn) do
    Sqlite.scalar!(conn, "SELECT COUNT(*) FROM work_units") || 0
  end

  # -------------------------------------------------------------------
  # model_rates
  # -------------------------------------------------------------------

  @doc "Upsert a model rate row (keyed on model)."
  @spec upsert_model_rate(Sqlite.conn(), map()) :: :ok
  def upsert_model_rate(conn, r) when is_map(r) do
    Sqlite.exec!(
      conn,
      """
      INSERT OR REPLACE INTO model_rates
        (model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m,
         effective_date, source)
      VALUES (?,?,?,?,?,?,?)
      """,
      [
        Map.get(r, :model),
        num(Map.get(r, :input_per_m)),
        num(Map.get(r, :output_per_m)),
        num(Map.get(r, :cache_read_per_m)),
        num(Map.get(r, :cache_write_per_m)),
        Map.get(r, :effective_date),
        Map.get(r, :source)
      ]
    )

    :ok
  end

  @doc "Return all model_rates as a `%{model => rates_map}` map."
  @spec all_model_rates(Sqlite.conn()) :: %{optional(String.t()) => map()}
  def all_model_rates(conn) do
    conn
    |> Sqlite.query!(
      "SELECT model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m, effective_date, source FROM model_rates"
    )
    |> Map.new(fn [m, i, o, cr, cw, ed, src] ->
      {m,
       %{
         input_per_m: i || 0.0,
         output_per_m: o || 0.0,
         cache_read_per_m: cr || 0.0,
         cache_write_per_m: cw || 0.0,
         effective_date: ed,
         source: src
       }}
    end)
  end

  # -------------------------------------------------------------------
  # ingest_offsets
  # -------------------------------------------------------------------

  @doc "Read a cursor value for `(source, cursor_key)` or `nil`."
  @spec get_offset(Sqlite.conn(), String.t(), String.t()) :: String.t() | nil
  def get_offset(conn, source, cursor_key) do
    Sqlite.scalar!(
      conn,
      "SELECT cursor_value FROM ingest_offsets WHERE source = ? AND cursor_key = ?",
      [source, cursor_key]
    )
  end

  @doc "Write a cursor value for `(source, cursor_key)`."
  @spec put_offset(Sqlite.conn(), String.t(), String.t(), term()) :: :ok
  def put_offset(conn, source, cursor_key, value) do
    Sqlite.exec!(
      conn,
      "INSERT OR REPLACE INTO ingest_offsets (source, cursor_key, cursor_value) VALUES (?,?,?)",
      [source, cursor_key, to_string(value)]
    )

    :ok
  end

  @doc "All cursors for a source as `%{cursor_key => cursor_value}`."
  @spec offsets_for(Sqlite.conn(), String.t()) :: %{optional(String.t()) => String.t()}
  def offsets_for(conn, source) do
    conn
    |> Sqlite.query!(
      "SELECT cursor_key, cursor_value FROM ingest_offsets WHERE source = ?",
      [source]
    )
    |> Map.new(fn [k, v] -> {k, v} end)
  end

  # -------------------------------------------------------------------
  # session_tags (operator/hook/API tag registrations)
  # -------------------------------------------------------------------

  @doc """
  Upsert the tag set for a `(source, session_id)` pair. `INSERT OR REPLACE` so a
  later registration for the same session wins.
  """
  @spec upsert_session_tags(Sqlite.conn(), String.t(), String.t(), [String.t()], String.t() | nil) ::
          :ok
  def upsert_session_tags(conn, source, session_id, tags, registered_at \\ nil)
      when is_list(tags) do
    Sqlite.exec!(
      conn,
      """
      INSERT OR REPLACE INTO session_tags (source, session_id, tags_json, registered_at)
      VALUES (?,?,?,?)
      """,
      [
        source,
        session_id,
        Jason.encode!(tags),
        registered_at || Blackbox.Ingest.Scanner.now_iso()
      ]
    )

    :ok
  end

  @doc """
  Return the registered tags for `(source, session_id)` as a list, or `nil` when
  no row exists (the caller then falls through to rules/defaults).
  """
  @spec get_session_tags(Sqlite.conn(), String.t() | nil, String.t() | nil) ::
          [String.t()] | nil
  def get_session_tags(_conn, nil, _), do: nil
  def get_session_tags(_conn, _, nil), do: nil

  def get_session_tags(conn, source, session_id) do
    case Sqlite.scalar!(
           conn,
           "SELECT tags_json FROM session_tags WHERE source = ? AND session_id = ?",
           [source, session_id]
         ) do
      json when is_binary(json) ->
        case Jason.decode(json) do
          {:ok, tags} when is_list(tags) -> tags
          _ -> nil
        end

      _ ->
        nil
    end
  end

  defp num(nil), do: 0.0
  defp num(n) when is_number(n), do: n / 1
  defp num(_), do: 0.0
end
