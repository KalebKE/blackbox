defmodule Blackbox.QueriesLedgerTest do
  @moduledoc """
  Ported assertions from skeleton-crew's `Crew.QueriesLedgerRedesignTest`.

  Seeding is rewritten as direct SQL into a per-test fixture DB (blackbox reads
  projections; it does not build them), replacing the crew tests'
  EventStore.append_event + projector-wait pattern.
  """

  use ExUnit.Case, async: false

  alias Blackbox.{Queries, FixtureDB}

  setup do
    path = FixtureDB.create!()
    prev = Application.get_env(:blackbox, :events_db_path)
    Application.put_env(:blackbox, :events_db_path, path)
    Blackbox.StoryPoints.clear_cache()

    on_exit(fn ->
      Application.put_env(:blackbox, :events_db_path, prev)
      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

    {:ok, db: path}
  end

  describe "vendor_for/1" do
    test "claude- prefix → :claude" do
      assert Queries.vendor_for("claude-sonnet-4-20250514") == :claude
      assert Queries.vendor_for("claude-opus-4-7") == :claude
    end

    test "gpt-/o1-/codex- prefixes → :codex" do
      assert Queries.vendor_for("gpt-5.5") == :codex
      assert Queries.vendor_for("gpt-5.4-mini") == :codex
      assert Queries.vendor_for("o1-preview") == :codex
      assert Queries.vendor_for("codex-mini") == :codex
    end

    test "unknown / nil → :unknown" do
      assert Queries.vendor_for(nil) == :unknown
      assert Queries.vendor_for("") == :unknown
      assert Queries.vendor_for("mystery-model") == :unknown
    end
  end

  describe "model_breakdown/1" do
    test "groups cost_synced events by model with merge_rate joined", %{db: path} do
      wi = "lr-mb-1"

      FixtureDB.insert_event(path,
        work_item_id: wi,
        repo_id: "lr-repo",
        event_type: "cost_synced",
        node_id: "implementing",
        payload: %{
          "model" => "claude-sonnet-4-20250514",
          "cost_usd" => 5.0,
          "input_tokens" => 1000,
          "output_tokens" => 500,
          "cache_read_tokens" => 200
        }
      )

      FixtureDB.insert_event(path,
        work_item_id: wi,
        repo_id: "lr-repo",
        event_type: "terminal_reached",
        node_id: "merged",
        payload: %{"outcome" => "merged", "final_node" => "merged"}
      )

      rows = Queries.model_breakdown(14)
      row = Enum.find(rows, &(&1.model == "claude-sonnet-4-20250514"))

      assert row
      assert row.vendor == :claude
      assert row.total_cost_usd == 5.0
      assert row.input_tokens == 1000
      assert row.impl_wis == 1
      assert row.merges == 1
      assert row.merge_rate == 1.0
    end

    test "empty when no cost_synced events" do
      assert Queries.model_breakdown(14) == []
    end
  end

  describe "model_complexity_matrix/1" do
    test "attributes a merged medium WI to its last implementing model", %{db: path} do
      wi = "lr-mx-1"

      FixtureDB.insert_event(path,
        work_item_id: wi,
        repo_id: "lr-repo",
        event_type: "node_entered",
        node_id: "intake",
        payload: %{"ctx" => %{"model_tier_labels" => "size:M effort/m"}}
      )

      FixtureDB.insert_event(path,
        work_item_id: wi,
        repo_id: "lr-repo",
        event_type: "cost_synced",
        node_id: "implementing",
        payload: %{"model" => "claude-opus-4-7", "cost_usd" => 3.0}
      )

      FixtureDB.insert_event(path,
        work_item_id: wi,
        repo_id: "lr-repo",
        event_type: "terminal_reached",
        node_id: "merged",
        payload: %{"outcome" => "merged"}
      )

      %{rows: rows} = Queries.model_complexity_matrix([])
      row = Enum.find(rows, &(&1.model == "claude-opus-4-7"))

      assert row
      assert row.by_bucket["medium"].n == 1
      assert row.by_bucket["medium"].rate == 1.0
    end
  end

  describe "rework_rate_by_model/1 + fleet_rework_rate/1" do
    test "force_approved at implementing counts as rework", %{db: path} do
      wi = "lr-rw-1"

      FixtureDB.insert_event(path,
        work_item_id: wi,
        repo_id: "lr-repo",
        event_type: "cost_synced",
        node_id: "implementing",
        payload: %{"model" => "claude-sonnet-4-20250514", "cost_usd" => 1.0}
      )

      FixtureDB.insert_event(path,
        work_item_id: wi,
        repo_id: "lr-repo",
        event_type: "force_approved",
        node_id: "implementing",
        payload: %{}
      )

      rows = Queries.rework_rate_by_model(14)
      row = Enum.find(rows, &(&1.model == "claude-sonnet-4-20250514"))

      assert row
      assert row.sessions == 1
      assert row.force_approves == 1
      assert row.rework_rate == 1.0

      assert Queries.fleet_rework_rate(14) == 1.0
    end

    test "fleet_rework_rate is 0.0 with no sessions" do
      assert Queries.fleet_rework_rate(14) == 0.0
    end
  end

  describe "vendor_daily_breakdown/1 + claude_daily_tokens/1" do
    test "splits Claude and Codex tokens by day", %{db: path} do
      FixtureDB.insert_event(path,
        work_item_id: "lr-vd-c",
        repo_id: "lr-repo",
        event_type: "cost_synced",
        node_id: "implementing",
        payload: %{
          "model" => "claude-sonnet-4-20250514",
          "cost_usd" => 2.0,
          "input_tokens" => 100,
          "output_tokens" => 50
        }
      )

      FixtureDB.insert_event(path,
        work_item_id: "lr-vd-x",
        repo_id: "lr-repo",
        event_type: "cost_synced",
        node_id: "implementing",
        payload: %{
          "model" => "gpt-5.5",
          "cost_usd" => 1.0,
          "input_tokens" => 80,
          "output_tokens" => 20
        }
      )

      daily = Queries.vendor_daily_breakdown(14)
      today = List.last(daily)

      assert today.claude_tokens == 150
      assert today.codex_tokens == 100
      assert today.claude_cost_usd == 2.0
      assert today.codex_cost_usd == 1.0

      claude = Queries.claude_daily_tokens(14)
      assert List.last(claude).total_tokens == 150
      assert List.last(claude).cost_usd == 2.0
    end

    test "empty days are filled with zeros" do
      daily = Queries.vendor_daily_breakdown(7)
      assert length(daily) == 7
      assert Enum.all?(daily, &(&1.claude_tokens == 0 and &1.codex_tokens == 0))
    end
  end

  describe "summaries never crash on an empty DB" do
    test "ledger_summary + vitals_summary + stats" do
      assert %{total_executions: _, by_model: _} = Queries.ledger_summary()
      assert %{total_executions: 0, failure_rates: []} = Queries.vitals_summary()
      assert %{dispatched: 0} = Queries.pr_guardian_stats()
      assert %{issues_decomposed: 0} = Queries.decomposition_stats()
      assert %{db_size_bytes: b} = Queries.event_store_stats()
      assert is_integer(b)
    end
  end
end
