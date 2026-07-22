defmodule Blackbox.DisciplineTest do
  use ExUnit.Case, async: false

  alias Blackbox.{Discipline, Store}

  setup do
    store =
      Path.join(System.tmp_dir!(), "bb_discipline_#{System.unique_integer([:positive])}.db")

    prev = Application.get_env(:blackbox, :store_db_path)
    Application.put_env(:blackbox, :store_db_path, store)

    on_exit(fn ->
      if prev,
        do: Application.put_env(:blackbox, :store_db_path, prev),
        else: Application.delete_env(:blackbox, :store_db_path)

      File.rm(store)
      File.rm(store <> "-wal")
      File.rm(store <> "-shm")
    end)

    {:ok, store: store}
  end

  defp now_iso, do: DateTime.utc_now() |> DateTime.to_iso8601()

  defp event(dedup, over) do
    Map.merge(
      %{
        ts: now_iso(),
        source: "codex",
        lane: nil,
        agent: "codex",
        model: "gpt-5.6-terra",
        session_id: "s1",
        project: nil,
        input_tokens: 100,
        output_tokens: 100,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        cost_usd_reported: nil,
        work_ref: nil,
        raw_ref: nil,
        dedup_key: dedup
      },
      over
    )
  end

  defp seed(store, rows) do
    Store.with_conn(store, fn conn -> Store.insert_usage_events(conn, rows) end)
  end

  describe "reasoning_by_effort/1" do
    test "share per model × effort; claude excluded; rows by volume", %{store: store} do
      seed(store, [
        # terra: flat near zero at both high and xhigh (the refusal shape)
        event("t1", %{requested_effort: "high", reasoning_tokens: 2, output_tokens: 98}),
        event("t2", %{requested_effort: "xhigh", reasoning_tokens: 3, output_tokens: 97}),
        event("t3", %{requested_effort: "xhigh", reasoning_tokens: 1, output_tokens: 99}),
        # sol: healthy climb
        event("s1", %{
          model: "gpt-5.6-sol",
          requested_effort: "xhigh",
          reasoning_tokens: 60,
          output_tokens: 40
        }),
        # claude event must NOT appear (agent scoping)
        event("c1", %{
          agent: "claude-code",
          model: "claude-opus-4-8",
          requested_effort: nil,
          reasoning_tokens: 0
        })
      ])

      %{cols: cols, rows: rows} = Discipline.reasoning_by_effort(30)

      assert cols == ["low", "medium", "high", "xhigh"]
      assert [%{model: "gpt-5.6-terra"} = terra, %{model: "gpt-5.6-sol"} = sol] = rows

      [low, medium, high, xhigh] = terra.cells
      assert low == %{share: nil, n: 0}
      assert medium == %{share: nil, n: 0}
      assert high.n == 1
      assert_in_delta high.share, 0.02, 0.001
      assert xhigh.n == 2
      assert_in_delta xhigh.share, 0.02, 0.001

      assert Enum.at(sol.cells, 3).n == 1
      assert_in_delta Enum.at(sol.cells, 3).share, 0.6, 0.001
    end

    test "nil-effort rows add an unspecified column only when present", %{store: store} do
      seed(store, [
        event("n1", %{requested_effort: nil, reasoning_tokens: 10, output_tokens: 90})
      ])

      %{cols: cols, rows: [row]} = Discipline.reasoning_by_effort(30)
      assert cols == ["unspecified", "low", "medium", "high", "xhigh"]
      assert [%{n: 1, share: share} | _] = row.cells
      assert_in_delta share, 0.1, 0.001
    end

    test "window excludes old events", %{store: store} do
      seed(store, [
        event("old", %{ts: "2020-01-01T00:00:00Z", requested_effort: "high"})
      ])

      assert %{rows: []} = Discipline.reasoning_by_effort(30)
    end
  end

  describe "thinking_points/1" do
    test "ratio + depth per claude model; codex excluded", %{store: store} do
      seed(store, [
        event("th1", %{
          agent: "claude-code",
          model: "claude-fable-5",
          thinking_chars: 500,
          thinking_turns: 1
        }),
        event("th2", %{
          agent: "claude-code",
          model: "claude-fable-5",
          thinking_chars: 576,
          thinking_turns: 1
        }),
        event("th3", %{
          agent: "claude-code",
          model: "claude-fable-5",
          thinking_chars: 0,
          thinking_turns: 0
        }),
        # codex row (thinking_turns nil) excluded
        event("th4", %{requested_effort: "high"})
      ])

      assert [%{model: "claude-fable-5", ratio: ratio, depth: 538, n: 3}] =
               Discipline.thinking_points(30)

      assert_in_delta ratio, 2 / 3, 0.001
    end
  end

  describe "edits_rows/1" do
    test "pct per (model, source) from session_behavior in window", %{store: store} do
      Store.with_conn(store, fn conn ->
        Store.upsert_session_behavior(conn, %{
          source: "claude",
          session_id: "s1",
          model: "claude-fable-5",
          last_ts: now_iso(),
          turns: 10,
          tool_calls: 40,
          edits_total: 16,
          edits_wo_read: 2,
          file: "/a"
        })

        Store.upsert_session_behavior(conn, %{
          source: "claude",
          session_id: "s2",
          model: "claude-fable-5",
          last_ts: now_iso(),
          turns: 5,
          tool_calls: 20,
          edits_total: 8,
          edits_wo_read: 1,
          file: "/b"
        })

        # Out of window — excluded.
        Store.upsert_session_behavior(conn, %{
          source: "claude",
          session_id: "s3",
          model: "claude-fable-5",
          last_ts: "2020-01-01T00:00:00Z",
          turns: 1,
          tool_calls: 1,
          edits_total: 100,
          edits_wo_read: 100,
          file: "/c"
        })
      end)

      assert [%{model: "claude-fable-5", source: "claude", pct: pct, n: 24}] =
               Discipline.edits_rows(30)

      assert_in_delta pct, 12.5, 0.001
    end
  end

  describe "outcome_rows/1" do
    test "delegates to quality_by_model with rework = review_fail + ci_fail" do
      path = Blackbox.FixtureDB.create!()
      prev = Application.get_env(:blackbox, :events_db_path)
      Application.put_env(:blackbox, :events_db_path, path)

      on_exit(fn ->
        if prev,
          do: Application.put_env(:blackbox, :events_db_path, prev),
          else: Application.delete_env(:blackbox, :events_db_path)
      end)

      Blackbox.FixtureDB.insert_event(path,
        work_item_id: "wi1",
        event_type: "cost_synced",
        node_id: "implementing",
        payload: %{model: "gpt-5.5"}
      )

      Blackbox.FixtureDB.insert_event(path,
        work_item_id: "wi1",
        event_type: "exit_contract_pass",
        node_id: "local_review"
      )

      Blackbox.FixtureDB.insert_event(path,
        work_item_id: "wi1",
        event_type: "exit_contract_fail",
        node_id: "local_review"
      )

      Blackbox.FixtureDB.insert_event(path,
        work_item_id: "wi1",
        event_type: "ci_passed"
      )

      assert [%{model: "gpt-5.5", review_pass_rate: 0.5, ci_pass_rate: 1.0, rework: 1}] =
               Discipline.outcome_rows(30)
    end
  end

  describe "coverage_matrix/0" do
    test "states which signal each source can report" do
      matrix = Discipline.coverage_matrix()
      by_source = Map.new(matrix, &{&1.source, &1})

      assert by_source["claude"].signals.reasoning_share == :no
      assert by_source["claude"].signals.thinking_depth == :yes
      assert by_source["claude"].signals.edits_wo_read == :yes
      assert by_source["codex"].signals.reasoning_share == :yes
      assert by_source["codex"].signals.thinking_depth == :no
      assert by_source["codex"].signals.edits_wo_read == :partial
      assert by_source["litellm"].signals.reasoning_share == :no

      assert is_binary(by_source["claude"].reasons.reasoning_share)
      assert is_binary(by_source["codex"].reasons.thinking_depth)
    end
  end
end
