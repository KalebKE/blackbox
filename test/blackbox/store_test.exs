defmodule Blackbox.StoreTest do
  use ExUnit.Case, async: true

  alias Blackbox.Store

  setup do
    path =
      Path.join(
        System.tmp_dir!(),
        "blackbox_store_#{System.unique_integer([:positive])}.db"
      )

    on_exit(fn ->
      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

    {:ok, path: path}
  end

  test "ensure_schema creates tables and stamps schema_version", %{path: path} do
    Store.with_conn(path, fn conn ->
      assert Store.schema_version(conn) == 1

      tables =
        Blackbox.Sqlite.query!(
          conn,
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        )
        |> List.flatten()

      assert "usage_events" in tables
      assert "work_units" in tables
      assert "model_rates" in tables
      assert "ingest_offsets" in tables
    end)
  end

  test "insert_usage_events dedups on dedup_key", %{path: path} do
    Store.with_conn(path, fn conn ->
      row = %{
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
        dedup_key: "abc:123"
      }

      assert Store.insert_usage_events(conn, [row]) == 1
      # Re-insert same dedup_key → ignored.
      assert Store.insert_usage_events(conn, [row]) == 0
      assert Store.count_usage_events(conn) == 1
    end)
  end

  test "upsert_work_unit is idempotent on (source, ref) and enforces points_method", %{path: path} do
    Store.with_conn(path, fn conn ->
      Store.upsert_work_unit(conn, %{
        source: "skeleton-crew",
        project: "billfold",
        ref: "bf1-auto",
        title: "thing",
        points: 3.0,
        points_method: "label",
        delivered_at: "2026-07-01T00:00:00Z",
        diff_stats_json: %{files_changed: 2, insertions: 10, deletions: 1}
      })

      # Upsert same ref with new points → replaces (still 1 row).
      Store.upsert_work_unit(conn, %{
        source: "skeleton-crew",
        project: "billfold",
        ref: "bf1-auto",
        points: 5.0,
        points_method: "estimated",
        delivered_at: "2026-07-01T00:00:00Z"
      })

      assert Store.count_work_units(conn) == 1

      [[points, method, diff]] =
        Blackbox.Sqlite.query!(
          conn,
          "SELECT points, points_method, diff_stats_json FROM work_units WHERE ref='bf1-auto'"
        )

      assert points == 5.0
      assert method == "estimated"
      # diff_stats_json cleared on replace (not carried over)
      assert is_nil(diff)
    end)
  end

  test "invalid points_method violates the CHECK constraint", %{path: path} do
    Store.with_conn(path, fn conn ->
      assert_raise RuntimeError, fn ->
        Store.upsert_work_unit(conn, %{
          source: "x",
          ref: "y",
          points: 1.0,
          points_method: "bogus",
          delivered_at: "2026-07-01T00:00:00Z"
        })
      end
    end)
  end

  test "model_rates upsert + all_model_rates round-trip", %{path: path} do
    Store.with_conn(path, fn conn ->
      Store.upsert_model_rate(conn, %{
        model: "opus",
        input_per_m: 5.0,
        output_per_m: 25.0,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
        effective_date: "2026-06-09",
        source: "pricing.yaml"
      })

      rates = Store.all_model_rates(conn)
      assert rates["opus"].input_per_m == 5.0
      assert rates["opus"].output_per_m == 25.0
      assert rates["opus"].source == "pricing.yaml"
    end)
  end

  test "ingest_offsets get/put round-trip", %{path: path} do
    Store.with_conn(path, fn conn ->
      assert Store.get_offset(conn, "claude", "/f.jsonl") == nil
      Store.put_offset(conn, "claude", "/f.jsonl", 4096)
      assert Store.get_offset(conn, "claude", "/f.jsonl") == "4096"
      Store.put_offset(conn, "claude", "/f.jsonl", 8192)
      assert Store.get_offset(conn, "claude", "/f.jsonl") == "8192"
      assert Store.offsets_for(conn, "claude") == %{"/f.jsonl" => "8192"}
    end)
  end
end
