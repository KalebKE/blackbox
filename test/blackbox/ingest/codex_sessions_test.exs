defmodule Blackbox.Ingest.CodexSessionsTest do
  use ExUnit.Case, async: true

  alias Blackbox.Ingest.CodexSessions
  alias Blackbox.{Sqlite, Store}

  setup do
    store =
      Path.join(System.tmp_dir!(), "bb_codex_store_#{System.unique_integer([:positive])}.db")

    root = Path.join(System.tmp_dir!(), "bb_codex_root_#{System.unique_integer([:positive])}")
    File.mkdir_p!(Path.join(root, "2026/07/01"))

    on_exit(fn ->
      File.rm_rf(root)
      File.rm(store)
      File.rm(store <> "-wal")
      File.rm(store <> "-shm")
    end)

    {:ok, store: store, root: root}
  end

  defp write_rollout(root, name, cwd, model, id, usage) do
    lines = [
      %{
        "type" => "session_meta",
        "timestamp" => "2026-07-01T09:00:00.000Z",
        "payload" => %{"id" => id, "cwd" => cwd}
      },
      %{"type" => "turn_context", "payload" => %{"model" => model}},
      %{
        "type" => "event_msg",
        "payload" => %{"type" => "token_count", "info" => %{"total_token_usage" => usage}}
      }
    ]

    path = Path.join([root, "2026/07/01", name])
    File.write!(path, Enum.map_join(lines, "\n", &Jason.encode!/1) <> "\n")
    path
  end

  test "one delta row per rollout with normalized token buckets", %{store: store, root: root} do
    cwd = Path.expand("~/.skeleton-crew/worktrees/OBD2/tqi5v1-auto-local_review")

    write_rollout(root, "rollout-a.jsonl", cwd, "gpt-5.3-codex", "sess-a", %{
      "input_tokens" => 1000,
      "cached_input_tokens" => 200,
      "output_tokens" => 300,
      "reasoning_output_tokens" => 50
    })

    summary = CodexSessions.scan(store_path: store, root: root, full: true)
    assert summary.source == "codex"
    assert summary.count == 1

    Store.with_conn(store, fn conn ->
      [[source, lane, work_ref, model, inp, out, cr, reason]] =
        Sqlite.query!(
          conn,
          "SELECT source, lane, work_ref, model, input_tokens, output_tokens, cache_read_tokens, reasoning_tokens FROM usage_events"
        )

      assert source == "skeleton-crew"
      assert lane == "pipeline"
      assert work_ref == "tqi5v1-auto"
      assert model == "gpt-5.3-codex"
      # uncached = 1000 - 200 = 800
      assert {inp, cr, out, reason} == {800, 200, 300, 50}
    end)
  end

  test "cumulative growth produces incremental deltas, not double counts", %{
    store: store,
    root: root
  } do
    cwd = "/Users/kaleb/Projects/foo"

    path =
      write_rollout(root, "rollout-b.jsonl", cwd, "gpt-5.3-codex", "sess-b", %{
        "input_tokens" => 500,
        "cached_input_tokens" => 100,
        "output_tokens" => 100,
        "reasoning_output_tokens" => 0
      })

    assert CodexSessions.scan(store_path: store, root: root).count == 1

    # Unchanged file → no new rows.
    assert CodexSessions.scan(store_path: store, root: root).count == 0

    # Session grows: cumulative now higher.
    File.rm!(path)

    write_rollout(root, "rollout-b.jsonl", cwd, "gpt-5.3-codex", "sess-b", %{
      "input_tokens" => 900,
      "cached_input_tokens" => 150,
      "output_tokens" => 250,
      "reasoning_output_tokens" => 20
    })

    assert CodexSessions.scan(store_path: store, root: root).count == 1

    Store.with_conn(store, fn conn ->
      # Two delta rows total.
      assert Store.count_usage_events(conn) == 2

      [[total_in, total_out, total_cr, total_reason]] =
        Sqlite.query!(
          conn,
          "SELECT SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens), SUM(reasoning_tokens) FROM usage_events"
        )

      # Sum of deltas equals the final cumulative (normalized).
      # uncached final = 900-150 = 750; cached 150; output 250; reasoning 20
      assert {total_in, total_out, total_cr, total_reason} == {750, 250, 150, 20}
    end)
  end

  defp write_rollout_with_effort(root, name, cwd, model, id, effort, usage) do
    lines = [
      %{
        "type" => "session_meta",
        "timestamp" => "2026-07-01T09:00:00.000Z",
        "payload" => %{"id" => id, "cwd" => cwd}
      },
      %{"type" => "turn_context", "payload" => %{"model" => model, "effort" => effort}},
      %{
        "type" => "event_msg",
        "payload" => %{"type" => "token_count", "info" => %{"total_token_usage" => usage}}
      }
    ]

    path = Path.join([root, "2026/07/01", name])
    File.write!(path, Enum.map_join(lines, "\n", &Jason.encode!/1) <> "\n")
    path
  end

  test "captures requested_effort from turn_context (last one wins)", %{
    store: store,
    root: root
  } do
    write_rollout_with_effort(
      root,
      "rollout-e.jsonl",
      "/Users/kaleb/Projects/foo",
      "gpt-5.6-terra",
      "sess-e",
      "xhigh",
      %{
        "input_tokens" => 100,
        "cached_input_tokens" => 0,
        "output_tokens" => 40,
        "reasoning_output_tokens" => 2
      }
    )

    assert CodexSessions.scan(store_path: store, root: root, full: true).count == 1

    Store.with_conn(store, fn conn ->
      [[effort]] = Sqlite.query!(conn, "SELECT requested_effort FROM usage_events")
      assert effort == "xhigh"
    end)
  end

  test "effort persists in the cursor across scans (delta without new turn_context)", %{
    store: store,
    root: root
  } do
    path =
      write_rollout_with_effort(
        root,
        "rollout-f.jsonl",
        "/Users/kaleb/Projects/foo",
        "gpt-5.6-terra",
        "sess-f",
        "high",
        %{
          "input_tokens" => 100,
          "cached_input_tokens" => 0,
          "output_tokens" => 40,
          "reasoning_output_tokens" => 5
        }
      )

    assert CodexSessions.scan(store_path: store, root: root).count == 1

    # Cursor carries the effort as a backward-compatible 5th field.
    Store.with_conn(store, fn conn ->
      assert Store.get_offset(conn, "codex", "sess-f") == "100,0,40,5,high"
    end)

    # Session grows with ONLY a new token_count (no fresh turn_context).
    File.write!(
      path,
      Jason.encode!(%{
        "type" => "event_msg",
        "payload" => %{
          "type" => "token_count",
          "info" => %{
            "total_token_usage" => %{
              "input_tokens" => 300,
              "cached_input_tokens" => 0,
              "output_tokens" => 90,
              "reasoning_output_tokens" => 9
            }
          }
        }
      }) <> "\n",
      [:append]
    )

    assert CodexSessions.scan(store_path: store, root: root).count == 1

    Store.with_conn(store, fn conn ->
      efforts =
        Sqlite.query!(conn, "SELECT DISTINCT requested_effort FROM usage_events")
        |> List.flatten()

      assert efforts == ["high"]
    end)
  end

  test "old 4-field cursors still parse (no effort)", %{store: store, root: root} do
    Store.with_conn(store, fn conn ->
      Store.put_offset(conn, "codex", "sess-g", "50,0,20,0")
    end)

    write_rollout(root, "rollout-g.jsonl", "/Users/kaleb/Projects/foo", "gpt-5.5", "sess-g", %{
      "input_tokens" => 100,
      "cached_input_tokens" => 0,
      "output_tokens" => 40,
      "reasoning_output_tokens" => 0
    })

    # Delta from the saved 4-field cursor: 50 uncached, 20 output.
    assert CodexSessions.scan(store_path: store, root: root).count == 1

    Store.with_conn(store, fn conn ->
      [[inp, out]] = Sqlite.query!(conn, "SELECT input_tokens, output_tokens FROM usage_events")
      assert {inp, out} == {50, 20}
    end)
  end

  test "skips malformed rollouts (no token_count / no cwd)", %{store: store, root: root} do
    path = Path.join([root, "2026/07/01", "rollout-bad.jsonl"])

    File.write!(
      path,
      Jason.encode!(%{"type" => "session_meta", "payload" => %{"id" => "x"}}) <> "\n"
    )

    assert CodexSessions.scan(store_path: store, root: root, full: true).count == 0
  end
end
