defmodule BlackboxWeb.LedgerLiveTest do
  @moduledoc """
  Ported from skeleton-crew's `Crew.Web.LedgerLiveTest`. Asserts the page mounts
  and renders its key sections against a seeded fixture DB (not pixel-perfect).
  """

  use BlackboxWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  alias Blackbox.FixtureDB

  setup do
    path = FixtureDB.create!()
    prev = Application.get_env(:blackbox, :events_db_path)
    Application.put_env(:blackbox, :events_db_path, path)
    Blackbox.StoryPoints.clear_cache()
    Blackbox.AgentKPIs.clear_cache()

    seed(path)

    on_exit(fn ->
      Application.put_env(:blackbox, :events_db_path, prev)
      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

    :ok
  end

  defp seed(path) do
    today = Date.utc_today() |> Date.to_iso8601()

    FixtureDB.insert_usage_message(path,
      day: today,
      lane: "pipeline",
      work_item_id: "ll-1",
      repo_id: "billfold",
      model: "claude-sonnet-4-20250514",
      input_tokens: 1000,
      output_tokens: 500,
      cost_usd: 6.0
    )

    FixtureDB.insert_node_execution(path,
      work_item_id: "ll-1",
      node_id: "implementing",
      model: "claude-sonnet-4-20250514",
      cost_usd: 6.0,
      input_tokens: 1000,
      output_tokens: 500,
      exit_status: "pass"
    )

    FixtureDB.insert_event(path,
      work_item_id: "ll-1",
      repo_id: "billfold",
      event_type: "cost_synced",
      node_id: "implementing",
      payload: %{
        "model" => "claude-sonnet-4-20250514",
        "cost_usd" => 6.0,
        "input_tokens" => 1000,
        "output_tokens" => 500
      }
    )
  end

  test "mounts and renders the key ledger sections", %{conn: conn} do
    {:ok, _view, html} = live(conn, "/ledger")

    assert html =~ "Pipeline"
    assert html =~ "Vendor split"
    assert html =~ "Token usage"
    assert html =~ "Model × complexity success rate"
    assert html =~ "Throughput"
    assert html =~ "Diagnostics"
  end

  test "the lookback dropdown re-queries without crashing", %{conn: conn} do
    {:ok, view, _html} = live(conn, "/ledger")

    html =
      view
      |> element("form.ledger-lookback")
      |> render_change(%{"lookback_days" => "7"})

    assert html =~ "7 days"
  end

  test "/ledger is reachable (deep-dive page; / is now the efficiency dashboard)", %{conn: conn} do
    {:ok, _view, html} = live(conn, "/ledger")
    assert html =~ "Ledger"
  end
end
