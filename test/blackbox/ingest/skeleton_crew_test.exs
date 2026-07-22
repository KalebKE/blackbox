defmodule Blackbox.Ingest.SkeletonCrewTest do
  use ExUnit.Case, async: false

  alias Blackbox.FixtureDB
  alias Blackbox.Ingest.SkeletonCrew
  alias Blackbox.{Sqlite, Store}

  setup do
    events = FixtureDB.create!()
    store = Path.join(System.tmp_dir!(), "bb_sc_store_#{System.unique_integer([:positive])}.db")

    prev = Application.get_env(:blackbox, :events_db_path)
    Application.put_env(:blackbox, :events_db_path, events)

    on_exit(fn ->
      Application.put_env(:blackbox, :events_db_path, prev)

      Enum.each([events, store], fn p ->
        File.rm(p)
        File.rm(p <> "-wal")
        File.rm(p <> "-shm")
      end)
    end)

    {:ok, events: events, store: store}
  end

  defp merge(events, wi, repo) do
    FixtureDB.insert_event(events,
      work_item_id: wi,
      repo_id: repo,
      event_type: "terminal_reached",
      node_id: "merged",
      payload: %{"outcome" => "merged"}
    )
  end

  defp node_entered(events, wi, repo, ctx) do
    FixtureDB.insert_event(events,
      work_item_id: wi,
      repo_id: repo,
      event_type: "node_entered",
      node_id: "implementing",
      payload: %{"ctx" => ctx}
    )
  end

  defp session_started(events, wi, repo, files, ins, del) do
    FixtureDB.insert_event(events,
      work_item_id: wi,
      repo_id: repo,
      event_type: "session_started",
      payload: %{
        "workspace_provenance" => %{
          "diff_summary" => %{"files_changed" => files, "insertions" => ins, "deletions" => del}
        }
      }
    )
  end

  test "explicit points from issue body beat everything", %{events: events, store: store} do
    node_entered(events, "bf1-auto", "billfold", %{
      "issue_body" => "Do it. **3 SP**",
      "effort" => "high",
      "issue_title" => "Feature"
    })

    session_started(events, "bf1-auto", "billfold", 50, 5000, 100)
    merge(events, "bf1-auto", "billfold")

    summary = SkeletonCrew.scan(store_path: store, full: true)
    assert summary.methods.explicit == 1

    Store.with_conn(store, fn conn ->
      [[ref, project, title, points, method]] =
        Sqlite.query!(conn, "SELECT ref, project, title, points, points_method FROM work_units")

      assert ref == "bf1-auto"
      assert project == "billfold"
      assert title == "Feature"
      assert points == 3.0
      assert method == "explicit"
    end)
  end

  test "falls back to effort label when no explicit marker", %{events: events, store: store} do
    node_entered(events, "bf2-auto", "billfold", %{
      "issue_body" => "no marker here",
      "effort" => "medium"
    })

    session_started(events, "bf2-auto", "billfold", 3, 100, 10)
    merge(events, "bf2-auto", "billfold")

    summary = SkeletonCrew.scan(store_path: store, full: true)
    assert summary.methods.label == 1

    Store.with_conn(store, fn conn ->
      [[points, method]] = Sqlite.query!(conn, "SELECT points, points_method FROM work_units")
      assert points == 3.0
      assert method == "label"
    end)
  end

  test "falls back to diff estimate when no marker and no label", %{events: events, store: store} do
    node_entered(events, "bf3-auto", "billfold", %{"issue_body" => "just prose", "effort" => nil})
    # 8 files → 3, 400 lines → 3 ⇒ estimated 3
    session_started(events, "bf3-auto", "billfold", 8, 350, 50)
    merge(events, "bf3-auto", "billfold")

    summary = SkeletonCrew.scan(store_path: store, full: true)
    assert summary.methods.estimated == 1

    Store.with_conn(store, fn conn ->
      [[points, method, diff]] =
        Sqlite.query!(conn, "SELECT points, points_method, diff_stats_json FROM work_units")

      assert points == 3.0
      assert method == "estimated"
      assert Jason.decode!(diff)["files_changed"] == 8
    end)
  end

  test "no resolvable points → no work_unit, counted as none", %{events: events, store: store} do
    node_entered(events, "bf4-auto", "billfold", %{
      "issue_body" => "prose only",
      "effort" => "epic"
    })

    session_started(events, "bf4-auto", "billfold", 0, 0, 0)
    merge(events, "bf4-auto", "billfold")

    summary = SkeletonCrew.scan(store_path: store, full: true)
    assert summary.methods.none == 1
    assert summary.count == 0

    Store.with_conn(store, fn conn ->
      assert Store.count_work_units(conn) == 0
    end)
  end

  test "cursor advances so rescan does not reprocess", %{events: events, store: store} do
    node_entered(events, "bf5-auto", "billfold", %{"issue_body" => "**2 SP**"})
    session_started(events, "bf5-auto", "billfold", 2, 20, 0)
    merge(events, "bf5-auto", "billfold")

    assert SkeletonCrew.scan(store_path: store).count == 1
    # Second scan sees the cursor past the terminal event → nothing new.
    assert SkeletonCrew.scan(store_path: store).count == 0

    # A new merge shows up and is picked up incrementally.
    node_entered(events, "bf6-auto", "billfold", %{"issue_body" => "**5 SP**"})
    session_started(events, "bf6-auto", "billfold", 4, 200, 0)
    merge(events, "bf6-auto", "billfold")

    assert SkeletonCrew.scan(store_path: store).count == 1

    Store.with_conn(store, fn conn ->
      assert Store.count_work_units(conn) == 2
    end)
  end
end
