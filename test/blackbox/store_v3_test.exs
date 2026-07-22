defmodule Blackbox.StoreV3Test do
  use ExUnit.Case, async: true

  alias Blackbox.{Sqlite, Store}

  setup do
    path = Path.join(System.tmp_dir!(), "bb_store_v3_#{System.unique_integer([:positive])}.db")

    on_exit(fn ->
      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

    {:ok, path: path}
  end

  defp base_row(dedup, extra) do
    Map.merge(
      %{
        ts: "2026-07-01T00:00:00Z",
        source: "claude",
        lane: "interactive",
        agent: "claude-code",
        model: "claude-opus-4-8",
        session_id: "s1",
        project: "blackbox",
        input_tokens: 100,
        output_tokens: 50,
        cache_read_tokens: 10,
        cache_write_tokens: 5,
        reasoning_tokens: 0,
        cost_usd_reported: nil,
        work_ref: nil,
        raw_ref: "file:1",
        dedup_key: dedup
      },
      extra
    )
  end

  test "fresh store opens at schema v3 with new columns + session_behavior table", %{path: path} do
    Store.with_conn(path, fn conn ->
      assert Store.schema_version(conn) == 3

      cols =
        Sqlite.query!(conn, "PRAGMA table_info(usage_events)")
        |> Enum.map(fn [_cid, name | _] -> name end)

      assert "thinking_chars" in cols
      assert "thinking_turns" in cols
      assert "requested_effort" in cols

      tables =
        Sqlite.query!(conn, "SELECT name FROM sqlite_master WHERE type='table'") |> List.flatten()

      assert "session_behavior" in tables
    end)
  end

  test "v2 db migrates forward to v3 preserving existing rows", %{path: path} do
    {:ok, conn} = Sqlite.open(path)

    Sqlite.exec!(conn, """
    CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT, source TEXT, lane TEXT, agent TEXT, model TEXT,
      session_id TEXT, project TEXT,
      input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0, cost_usd_reported REAL,
      work_ref TEXT, raw_ref TEXT, cwd TEXT, dedup_key TEXT UNIQUE
    )
    """)

    Sqlite.exec!(
      conn,
      "INSERT INTO usage_events (model, input_tokens, dedup_key) VALUES (?,?,?)",
      ["claude-opus-4-8", 42, "keep-me"]
    )

    Sqlite.exec!(conn, "PRAGMA user_version = 2")
    Sqlite.close(conn)

    Store.with_conn(path, fn conn ->
      assert Store.schema_version(conn) == 3

      [[model, input]] =
        Sqlite.query!(conn, "SELECT model, input_tokens FROM usage_events WHERE dedup_key='keep-me'")

      assert model == "claude-opus-4-8"
      assert input == 42
    end)
  end

  test "insert conflict-update restamps new columns without a new row", %{path: path} do
    Store.with_conn(path, fn conn ->
      # First insert: thinking cols nil.
      assert Store.insert_usage_events(conn, [base_row("dk1", %{})]) == 1

      # Re-insert same dedup_key WITH thinking data → 0 new rows, but cols restamped.
      assert Store.insert_usage_events(
               conn,
               [base_row("dk1", %{thinking_chars: 500, thinking_turns: 1})]
             ) == 0

      assert Store.count_usage_events(conn) == 1

      [[tc, tt]] =
        Sqlite.query!(conn, "SELECT thinking_chars, thinking_turns FROM usage_events WHERE dedup_key='dk1'")

      assert tc == 500
      assert tt == 1

      # A genuinely new dedup_key still counts as 1 and writes its tags.
      assert Store.insert_usage_events(conn, [base_row("dk2", %{tags: ["hotfix"]})]) == 1

      tags =
        Sqlite.query!(
          conn,
          "SELECT t.tag FROM usage_event_tags t JOIN usage_events e ON e.id = t.event_id WHERE e.dedup_key='dk2'"
        )
        |> List.flatten()

      assert tags == ["hotfix"]
    end)
  end

  test "conflict-update never clobbers an existing value with nil", %{path: path} do
    Store.with_conn(path, fn conn ->
      Store.insert_usage_events(conn, [base_row("dk3", %{requested_effort: "xhigh"})])
      # Rescan without effort must keep xhigh (COALESCE(excluded, existing)).
      Store.insert_usage_events(conn, [base_row("dk3", %{})])

      [[eff]] =
        Sqlite.query!(conn, "SELECT requested_effort FROM usage_events WHERE dedup_key='dk3'")

      assert eff == "xhigh"
    end)
  end

  test "upsert_session_behavior round-trips and replaces on conflict", %{path: path} do
    Store.with_conn(path, fn conn ->
      Store.upsert_session_behavior(conn, %{
        source: "claude",
        session_id: "sb1",
        model: "claude-opus-4-8",
        last_ts: "2026-07-01T00:00:00Z",
        turns: 5,
        tool_calls: 10,
        edits_total: 3,
        edits_wo_read: 1,
        file: "/f.jsonl"
      })

      Store.upsert_session_behavior(conn, %{
        source: "claude",
        session_id: "sb1",
        model: "claude-opus-4-8",
        last_ts: "2026-07-02T00:00:00Z",
        turns: 8,
        tool_calls: 20,
        edits_total: 6,
        edits_wo_read: 2,
        file: "/f.jsonl"
      })

      [[turns, calls, et, ewr, last]] =
        Sqlite.query!(
          conn,
          "SELECT turns, tool_calls, edits_total, edits_wo_read, last_ts FROM session_behavior WHERE source='claude' AND session_id='sb1' AND model='claude-opus-4-8'"
        )

      assert {turns, calls, et, ewr} == {8, 20, 6, 2}
      assert last == "2026-07-02T00:00:00Z"

      assert Sqlite.scalar!(conn, "SELECT COUNT(*) FROM session_behavior") == 1
    end)
  end
end
