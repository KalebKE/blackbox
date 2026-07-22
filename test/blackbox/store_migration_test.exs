defmodule Blackbox.StoreMigrationTest do
  use ExUnit.Case, async: true

  alias Blackbox.{Sqlite, Store}

  setup do
    path =
      Path.join(System.tmp_dir!(), "bb_store_mig_#{System.unique_integer([:positive])}.db")

    on_exit(fn ->
      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

    {:ok, path: path}
  end

  # Build a v1-shaped fixture: the pre-migration usage_events shape (no cwd, no
  # tag tables) with user_version stamped at 1, seeded with known per-lane totals.
  defp seed_v1(path, events, work_units) do
    {:ok, conn} = Sqlite.open(path)

    Sqlite.exec!(conn, """
    CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT, source TEXT, lane TEXT, agent TEXT, model TEXT,
      session_id TEXT, project TEXT,
      input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0, cost_usd_reported REAL,
      work_ref TEXT, raw_ref TEXT, dedup_key TEXT UNIQUE
    )
    """)

    Sqlite.exec!(conn, """
    CREATE TABLE work_units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT, project TEXT, ref TEXT, title TEXT,
      points REAL, points_method TEXT, started_at TEXT, delivered_at TEXT,
      diff_stats_json TEXT, UNIQUE(source, ref)
    )
    """)

    Enum.each(events, fn e ->
      Sqlite.exec!(
        conn,
        "INSERT INTO usage_events (lane, model, input_tokens, output_tokens, dedup_key) VALUES (?,?,?,?,?)",
        [e.lane, "claude-opus-4-8", e.input, e.output, e.dedup_key]
      )
    end)

    Enum.each(work_units, fn w ->
      Sqlite.exec!(
        conn,
        "INSERT INTO work_units (source, ref, points, points_method, delivered_at) VALUES (?,?,?,?,?)",
        [w.source, w.ref, w.points, "label", "2026-07-01T00:00:00Z"]
      )
    end)

    Sqlite.exec!(conn, "PRAGMA user_version = 1")
    Sqlite.close(conn)
  end

  defp per_tag_tokens(conn) do
    Sqlite.query!(conn, """
    SELECT t.tag, SUM(e.input_tokens + e.output_tokens)
    FROM usage_event_tags t JOIN usage_events e ON e.id = t.event_id
    GROUP BY t.tag
    """)
    |> Map.new(fn [tag, tokens] -> {tag, tokens} end)
  end

  test "opening a v1 db migrates to v2: cwd column + tag tables exist", %{path: path} do
    seed_v1(path, [], [])

    Store.with_conn(path, fn conn ->
      assert Store.schema_version(conn) == 3

      tables =
        Sqlite.query!(conn, "SELECT name FROM sqlite_master WHERE type='table'")
        |> List.flatten()

      assert "usage_event_tags" in tables
      assert "session_tags" in tables
      assert "work_unit_tags" in tables

      cols =
        Sqlite.query!(conn, "PRAGMA table_info(usage_events)")
        |> Enum.map(fn [_cid, name | _] -> name end)

      assert "cwd" in cols
    end)
  end

  test "v2 backfill: per-tag token totals equal the former per-lane totals", %{path: path} do
    events = [
      %{lane: "pipeline", input: 100, output: 50, dedup_key: "a"},
      %{lane: "pipeline", input: 200, output: 100, dedup_key: "b"},
      %{lane: "oversight", input: 10, output: 5, dedup_key: "c"},
      %{lane: "interactive", input: 40, output: 20, dedup_key: "d"}
    ]

    seed_v1(path, events, [
      %{source: "skeleton-crew", ref: "wi1", points: 3.0},
      %{source: "skeleton-crew", ref: "wi2", points: 5.0}
    ])

    Store.with_conn(path, fn conn ->
      by_tag = per_tag_tokens(conn)

      # per-lane totals: pipeline = (100+50)+(200+100)=450, oversight=15, interactive=60
      assert by_tag["skeleton-crew"] == 450
      assert by_tag["oversight"] == 15
      assert by_tag["interactive"] == 60

      # work_units → work_unit_tags = source
      wu_tags =
        Sqlite.query!(conn, "SELECT tag, COUNT(*) FROM work_unit_tags GROUP BY tag")
        |> Map.new(fn [t, c] -> {t, c} end)

      assert wu_tags["skeleton-crew"] == 2
    end)
  end

  test "migration is idempotent (reopen is a no-op)", %{path: path} do
    seed_v1(path, [%{lane: "pipeline", input: 1, output: 1, dedup_key: "x"}], [])

    Store.with_conn(path, fn conn -> assert Store.schema_version(conn) == 3 end)

    # Second open must not duplicate tag rows or bump version further.
    Store.with_conn(path, fn conn ->
      assert Store.schema_version(conn) == 3
      count = Sqlite.scalar!(conn, "SELECT COUNT(*) FROM usage_event_tags")
      assert count == 1
    end)
  end

  test "a fresh store opens directly at v2 with tag tables", %{path: path} do
    Store.with_conn(path, fn conn ->
      assert Store.schema_version(conn) == 3

      cols =
        Sqlite.query!(conn, "PRAGMA table_info(usage_events)")
        |> Enum.map(fn [_cid, name | _] -> name end)

      assert "cwd" in cols
    end)
  end
end
