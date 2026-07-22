defmodule BlackboxWeb.EfficiencyLiveTest do
  use BlackboxWeb.ConnCase

  import Phoenix.LiveViewTest

  alias Blackbox.Store

  setup do
    path = Path.join(System.tmp_dir!(), "bb_eff_live_#{System.unique_integer([:positive])}.db")
    prev = Application.get_env(:blackbox, :store_db_path)
    Application.put_env(:blackbox, :store_db_path, path)

    on_exit(fn ->
      if prev,
        do: Application.put_env(:blackbox, :store_db_path, prev),
        else: Application.delete_env(:blackbox, :store_db_path)

      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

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

      Store.insert_usage_events(conn, [
        %{
          ts: "2026-07-01T00:00:00Z",
          source: "skeleton-crew",
          lane: "pipeline",
          agent: "claude-code",
          model: "claude-opus-4-8",
          session_id: "s1",
          project: "billfold",
          input_tokens: 1_000_000,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: nil,
          work_ref: "bf1-auto",
          raw_ref: "/x",
          dedup_key: "u1",
          tags: ["skeleton-crew"]
        }
      ])

      Store.upsert_work_unit(conn, %{
        source: "skeleton-crew",
        project: "billfold",
        ref: "bf1-auto",
        title: "t",
        points: 5.0,
        points_method: "label",
        delivered_at: "2026-07-01T02:00:00Z",
        tags: ["skeleton-crew"]
      })
    end)

    :ok
  end

  test "renders the efficiency dashboard with fleet numbers", %{conn: conn} do
    {:ok, view, html} = live(conn, ~p"/")

    assert html =~ "Fleet efficiency"
    assert html =~ "Tokens / SP"
    assert html =~ "Source coverage"
    # 1,000,000 tokens over 5 SP (all-time window default is 30d; fixtures are
    # recent-ish — use the All time window to be robust).
    view |> element("form") |> render_change(%{"window" => "all", "tag" => "__all__"})
    assert render(view) =~ "200.0k"
  end

  test "shows the per-tag panel and a tag filter", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/")

    html = view |> element("form") |> render_change(%{"window" => "all", "tag" => "__all__"})
    assert html =~ "Per tag"
    # tag filter option present
    assert html =~ "skeleton-crew"

    # Scoping to the skeleton-crew tag keeps the 200.0k tokens/SP headline.
    scoped =
      view |> element("form") |> render_change(%{"window" => "all", "tag" => "skeleton-crew"})

    assert scoped =~ "Efficiency for tag"
    assert scoped =~ "200.0k"
  end

  test "efficiency is the first nav link and ledger still reachable", %{conn: conn} do
    {:ok, _view, html} = live(conn, ~p"/")
    # Efficiency nav link is active (first link, current page)
    assert html =~ ~s(<a href="/" class="nav-link nav-link--active")
    assert html =~ "Efficiency"
    assert html =~ ~s(href="/ledger")
  end
end
