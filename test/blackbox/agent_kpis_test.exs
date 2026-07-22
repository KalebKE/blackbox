defmodule Blackbox.AgentKPIsTest do
  @moduledoc """
  Ported assertions from skeleton-crew's `Crew.Queries.AgentKPIsTest`, with
  direct-SQL fixture seeding. Covers the inlined `classification/1` and the
  success-rate / per-SP aggregations.
  """

  use ExUnit.Case, async: false

  alias Blackbox.{AgentKPIs, FixtureDB}

  setup do
    path = FixtureDB.create!()
    prev = Application.get_env(:blackbox, :events_db_path)
    Application.put_env(:blackbox, :events_db_path, path)
    AgentKPIs.clear_cache()
    Blackbox.StoryPoints.clear_cache()

    on_exit(fn ->
      Application.put_env(:blackbox, :events_db_path, prev)
      AgentKPIs.clear_cache()
      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

    {:ok, db: path}
  end

  describe "classification/1" do
    test "outcome=merged → :success" do
      assert AgentKPIs.classification(%{"outcome" => "merged"}) == :success
    end

    test "outcome=killed → :failure" do
      assert AgentKPIs.classification(%{"outcome" => "killed"}) == :failure
    end

    test "intake bounce → :policy" do
      assert AgentKPIs.classification(%{"final_node" => "intake", "condition" => "bounced"}) ==
               :policy
    end

    test "human_required-shaped outcomes → :human_required" do
      assert AgentKPIs.classification(%{"outcome" => "escalation_exhausted"}) == :human_required
      assert AgentKPIs.classification(%{"outcome" => "cluster_blocked"}) == :human_required
      assert AgentKPIs.classification(%{"final_node" => "human_required"}) == :human_required
    end

    test "legacy docked/merged final_node → :success" do
      assert AgentKPIs.classification(%{"final_node" => "docked"}) == :success
      assert AgentKPIs.classification(%{"final_node" => "merged"}) == :success
    end

    test "non-map / unknown → :failure" do
      assert AgentKPIs.classification(nil) == :failure
      assert AgentKPIs.classification(%{"final_node" => "killed"}) == :failure
    end
  end

  describe "success_rate/2" do
    test "excludes policy/human_required from the denominator", %{db: path} do
      # one success, one failure, one human_required (excluded)
      FixtureDB.insert_event(path,
        work_item_id: "ak-1",
        event_type: "terminal_reached",
        node_id: "merged",
        payload: %{"outcome" => "merged"}
      )

      FixtureDB.insert_event(path,
        work_item_id: "ak-2",
        event_type: "terminal_reached",
        node_id: "killed",
        payload: %{"outcome" => "killed"}
      )

      FixtureDB.insert_event(path,
        work_item_id: "ak-3",
        event_type: "terminal_reached",
        node_id: "human_required",
        payload: %{"final_node" => "human_required"}
      )

      result = AgentKPIs.success_rate(:h24)

      assert result.success == 1
      assert result.failure == 1
      assert result.policy == 1
      assert result.success_rate == 0.5
    end

    test "0.0 when there are no terminals" do
      assert AgentKPIs.success_rate(:h24).success_rate == 0.0
    end
  end

  describe "tokens_per_story_point/2" do
    test "sums implementing tokens over merged WIs with story points", %{db: path} do
      wi = "ak-sp-1"

      FixtureDB.insert_event(path,
        work_item_id: wi,
        event_type: "terminal_reached",
        node_id: "merged",
        payload: %{"outcome" => "merged"}
      )

      FixtureDB.insert_event(path,
        work_item_id: wi,
        event_type: "node_entered",
        node_id: "implementing",
        payload: %{"ctx" => %{"issue_body" => "Estimate: **3 SP**", "effort" => "medium"}}
      )

      FixtureDB.insert_event(path,
        work_item_id: wi,
        event_type: "cost_synced",
        node_id: "implementing",
        payload: %{
          "model" => "claude-sonnet-4-20250514",
          "input_tokens" => 900,
          "output_tokens" => 300,
          "cost_usd" => 4.0,
          "agent_type" => "claude_pipeline"
        }
      )

      result = AgentKPIs.tokens_per_story_point(:h24)

      assert result.story_points == 3.0
      assert result.tokens == 1200
      assert result.tokens_per_sp == 400.0
    end
  end
end
