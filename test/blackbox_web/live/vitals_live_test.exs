defmodule BlackboxWeb.VitalsLiveTest do
  @moduledoc """
  Ported from skeleton-crew's `Crew.Web.VitalsLiveTest`. Asserts the page mounts
  and renders its key sections against a seeded fixture DB.
  """

  use BlackboxWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  alias Blackbox.FixtureDB

  setup do
    path = FixtureDB.create!()
    prev = Application.get_env(:blackbox, :events_db_path)
    Application.put_env(:blackbox, :events_db_path, path)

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
    FixtureDB.insert_node_execution(path,
      work_item_id: "vl-1",
      node_id: "local_review",
      model: "claude-sonnet-4-20250514",
      exit_status: "pass",
      quality_metrics_json: %{
        "transcript" => %{
          "behavior" => %{"reasoningLoopsPer1k" => 2.0, "simplestPer1k" => 1.0},
          "ratios" => %{"readEdit" => 8.0, "editsWithoutReadPct" => 1.0},
          "context" => %{
            "avgContextTokens" => 1000,
            "maxContextTokens" => 2000,
            "cacheHitRatio" => 0.8
          }
        }
      }
    )

    # a stuck WI so the "Stuck work items" card has a row
    old = DateTime.utc_now() |> DateTime.add(-3600, :second) |> DateTime.to_iso8601()

    FixtureDB.insert_status(path,
      work_item_id: "vl-stuck",
      repo_id: "billfold",
      current_node_id: "implementing",
      updated_at: old
    )
  end

  test "mounts and renders the key vitals sections", %{conn: conn} do
    {:ok, _view, html} = live(conn, "/vitals")

    assert html =~ "Stuck work items"
    assert html =~ "Behavioral signals"
    assert html =~ "Per-node failure rate"
    assert html =~ "PR Guardian"
    assert html =~ "Event Store"
  end

  test "renders the seeded stuck WI", %{conn: conn} do
    {:ok, _view, html} = live(conn, "/vitals")
    assert html =~ "vl-stuck"
  end
end
