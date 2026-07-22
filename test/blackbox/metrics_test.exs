defmodule Blackbox.MetricsTest do
  use ExUnit.Case, async: false

  alias Blackbox.{Metrics, Store}

  setup do
    path = Path.join(System.tmp_dir!(), "bb_metrics_#{System.unique_integer([:positive])}.db")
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

    seed(path)
    {:ok, path: path}
  end

  defp seed(path) do
    Store.with_conn(path, fn conn ->
      # opus rates so cost is deterministic
      Store.upsert_model_rate(conn, %{
        model: "opus",
        input_per_m: 5.0,
        output_per_m: 25.0,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
        effective_date: "2026-06-09",
        source: "pricing.yaml"
      })

      # Pipeline usage priced via rates (1M output @ opus = $25)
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
          output_tokens: 1_000_000,
          cache_read_tokens: 1_000_000,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: nil,
          work_ref: "bf1-auto",
          raw_ref: "/x",
          dedup_key: "u1"
        },
        # Interactive usage with a REPORTED cost (3b-style) — precedence path
        %{
          ts: "2026-07-01T01:00:00Z",
          source: "litellm",
          lane: "interactive",
          agent: "gemini",
          model: "gemini-x",
          session_id: "s2",
          project: "web",
          input_tokens: 500_000,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: 2.0,
          work_ref: nil,
          raw_ref: nil,
          dedup_key: "u2"
        }
      ])

      # 5 SP delivered today
      Store.upsert_work_unit(conn, %{
        source: "skeleton-crew",
        project: "billfold",
        ref: "bf1-auto",
        title: "t",
        points: 5.0,
        points_method: "label",
        delivered_at: "2026-07-01T02:00:00Z"
      })
    end)
  end

  test "fleet_summary is waste-inclusive and honors reported-cost precedence" do
    s = Metrics.fleet_summary(:all)

    # tokens_total = all lanes: (1M+1M+1M) + 500k = 3.5M
    assert s.tokens_total == 3_500_000
    assert s.sp_delivered == 5.0

    # cost: pipeline priced = input 5 + output 25 + cache_read 0.5 = 30.5
    #       interactive reported = 2.0  ⇒ 32.5
    assert_in_delta s.cost_usd, 32.5, 0.001
    assert_in_delta s.cost_per_sp, 6.5, 0.001
    assert s.tokens_per_sp == 700_000
  end

  test "cache_hit_ratio computed from input + cache_read" do
    s = Metrics.fleet_summary(:all)
    # total input = 1.5M, cache_read = 1M ⇒ 1M / 2.5M = 0.4
    assert_in_delta s.cache_hit_ratio, 0.4, 0.001
  end

  test "coverage reports per-source rows" do
    cov = Metrics.coverage() |> Map.new(&{&1.source, &1})
    assert Map.has_key?(cov, "claude")
    assert Map.has_key?(cov, "codex")
    assert cov["skeleton-crew"].items == 1
  end

  test "windowing excludes out-of-window usage" do
    # 3650-day window includes everything; a 1-day window relative to now
    # (2026-07 fixtures are in the past) excludes the fixtures.
    assert Metrics.fleet_summary(3650).tokens_total >= 3_500_000
    assert Metrics.fleet_summary(1).tokens_total == 0
  end

  # Tag support requires tagged fixtures; seed a couple of tag rows.
  defp tag_fixtures(path) do
    Store.with_conn(path, fn conn ->
      # event u1 (skeleton-crew source) → tags skeleton-crew + billfold (multi-tag)
      [[u1]] = Blackbox.Sqlite.query!(conn, "SELECT id FROM usage_events WHERE dedup_key='u1'")
      [[u2]] = Blackbox.Sqlite.query!(conn, "SELECT id FROM usage_events WHERE dedup_key='u2'")
      Store.insert_event_tags(conn, u1, ["skeleton-crew", "billfold"])
      Store.insert_event_tags(conn, u2, ["interactive"])

      [[w1]] = Blackbox.Sqlite.query!(conn, "SELECT id FROM work_units WHERE ref='bf1-auto'")

      Blackbox.Sqlite.exec!(
        conn,
        "INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag) VALUES (?,?)",
        [w1, "skeleton-crew"]
      )

      Blackbox.Sqlite.exec!(
        conn,
        "INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag) VALUES (?,?)",
        [w1, "billfold"]
      )
    end)
  end

  test "by_tag: multi-tagged events count under each tag", %{path: path} do
    tag_fixtures(path)
    tags = Metrics.by_tag(:all) |> Map.new(&{&1.key, &1})

    # u1 (3M tokens) is tagged both skeleton-crew and billfold
    assert tags["skeleton-crew"].tokens == 3_000_000
    assert tags["billfold"].tokens == 3_000_000
    assert tags["interactive"].tokens == 500_000

    # column sum (6.5M) exceeds fleet total (3.5M) — the multi-tag property
    total = tags |> Map.values() |> Enum.map(& &1.tokens) |> Enum.sum()
    assert total == 6_500_000
    assert total > Metrics.fleet_summary(:all).tokens_total
  end

  test "distinct_tags lists the vocabulary", %{path: path} do
    tag_fixtures(path)
    assert Metrics.distinct_tags() == ["billfold", "interactive", "skeleton-crew"]
  end

  test "by_tag rows carry SP from work_unit_tags", %{path: path} do
    tag_fixtures(path)
    tags = Metrics.by_tag(:all) |> Map.new(&{&1.key, &1})

    assert tags["skeleton-crew"].sp == 5.0
    assert tags["billfold"].sp == 5.0
    assert tags["interactive"].sp == 0.0
  end

  test "by_source rows carry SP by work-unit source (not harness)" do
    sources = Metrics.by_source(:all) |> Map.new(&{&1.key, &1})

    assert sources["skeleton-crew"].sp == 5.0
    assert sources["litellm"].sp == 0.0
  end

  test "by_model attributes SP to the max-token model on each work unit" do
    models = Metrics.by_model(:all) |> Map.new(&{&1.key, &1})

    # u1 (claude-opus-4-8, source skeleton-crew, work_ref bf1-auto) is the only
    # event matching work unit bf1-auto → it takes all 5 SP.
    assert models["claude-opus-4-8"].sp == 5.0
    assert_in_delta models["claude-opus-4-8"].cost_per_sp, 30.5 / 5, 0.001

    # gemini-x has usage but no attributable work → 0 SP, nil $/SP.
    assert models["gemini-x"].sp == 0.0
    assert models["gemini-x"].cost_per_sp == nil
  end

  test "daily_series aggregates per calendar day with billable/cached split" do
    [row] = Metrics.daily_series(:all)

    assert row.date == "2026-07-01"
    assert row.tokens == 3_500_000
    assert_in_delta row.cost, 32.5, 0.001
    assert row.sp == 5.0
    assert row.billable == 2_500_000
    assert row.cached == 1_000_000
    # Trailing-7-day ratios on the only day = the day's own ratio.
    assert row.tokens_per_sp == 700_000
    assert_in_delta row.cost_per_sp, 6.5, 0.001
  end

  test "daily_series zero-fills gaps and uses trailing-7d ratios", %{path: path} do
    Store.with_conn(path, fn conn ->
      Store.insert_usage_events(conn, [
        %{
          ts: "2026-07-04T00:00:00Z",
          source: "skeleton-crew",
          lane: "pipeline",
          agent: "claude-code",
          model: "claude-opus-4-8",
          session_id: "s3",
          project: "billfold",
          input_tokens: 0,
          output_tokens: 1_000_000,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: nil,
          work_ref: nil,
          raw_ref: nil,
          dedup_key: "u3"
        }
      ])
    end)

    rows = Metrics.daily_series(:all)
    assert Enum.map(rows, & &1.date) == ~w(2026-07-01 2026-07-02 2026-07-03 2026-07-04)

    gap = Enum.at(rows, 1)
    assert {gap.tokens, gap.sp, gap.billable} == {0, 0.0, 0}
    # Trailing window still sees 07-01's SP → ratio present, not nil.
    assert gap.tokens_per_sp == 700_000

    last = List.last(rows)
    # Trailing 7d at 07-04: tokens 4.5M over 5 SP.
    assert last.tokens_per_sp == 900_000
  end

  test "daily_series with no SP in the trailing window yields nil ratios", %{path: path} do
    Store.with_conn(path, fn conn ->
      Blackbox.Sqlite.exec!(conn, "DELETE FROM work_units")
    end)

    [row] = Metrics.daily_series(:all)
    assert row.sp == 0.0
    assert row.tokens_per_sp == nil
    assert row.cost_per_sp == nil
  end

  test "coverage includes the litellm adapter" do
    cov = Metrics.coverage() |> Map.new(&{&1.source, &1})
    assert Map.has_key?(cov, "litellm")
  end

  test "tag-scoped fleet_summary scopes tokens and SP", %{path: path} do
    tag_fixtures(path)

    s = Metrics.fleet_summary(:all, "skeleton-crew")
    # only u1's 3M tokens carry the skeleton-crew tag
    assert s.tokens_total == 3_000_000
    # w1 (5 SP) carries the skeleton-crew tag
    assert s.sp_delivered == 5.0
    assert s.tokens_per_sp == 600_000

    interactive = Metrics.fleet_summary(:all, "interactive")
    assert interactive.tokens_total == 500_000
    # no work unit tagged interactive → 0 SP
    assert interactive.sp_delivered == 0.0
  end
end
