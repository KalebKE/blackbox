defmodule Blackbox.Metrics do
  @moduledoc """
  Efficiency metrics computed over blackbox's canonical store ONLY.

  Reads `usage_events`, `work_units`, `model_rates`, `ingest_offsets` (never
  events.db — that's the adapters' job). The headline lens is
  **waste-inclusive**: `tokens_total` counts every lane's tokens, divided by
  story points delivered in the window (`tokens_per_sp`). Cost honors per-row
  `cost_usd_reported` when present (3b sources) and otherwise prices tokens via
  `model_rates`.

  `window_days` is an integer (rolling window) or `:all`.
  """

  alias Blackbox.{Sqlite, Store}

  @type window :: pos_integer() | :all

  @doc """
  Fleet summary for the window: total tokens, SP delivered, tokens/SP, cost,
  cost/SP, velocity (SP/day, spend/day), and cache-hit ratio.

  With a non-nil `tag`, the whole summary is scoped to that tag: tokens/cost from
  events carrying the tag (`usage_event_tags`), SP from work units carrying it
  (`work_unit_tags`).
  """
  @spec fleet_summary(window(), String.t() | nil) :: map()
  def fleet_summary(window \\ :all, tag \\ nil) do
    Store.with_conn(fn conn ->
      rates = Store.all_model_rates(conn)

      agg = total_aggregate(conn, rates, window, tag)
      total = Enum.at(agg, 0, zero_group())

      {sp, delivered_days} = sp_delivered(conn, window, tag)
      days = effective_days(conn, window, tag)

      tokens_per_sp = safe_div(total.tokens, sp)
      cost_per_sp = safe_div(total.cost, sp)

      %{
        window: window,
        tokens_total: total.tokens,
        sp_delivered: Float.round(sp, 1),
        tokens_per_sp: round(tokens_per_sp),
        cost_usd: Float.round(total.cost, 2),
        cost_per_sp: Float.round(cost_per_sp, 2),
        sp_per_day: Float.round(safe_div(sp, days), 2),
        spend_per_day: Float.round(safe_div(total.cost, days), 2),
        cache_hit_ratio: Float.round(cache_ratio(total), 4),
        delivered_days: delivered_days,
        tag: tag
      }
    end)
  end

  @doc """
  Attributed tokens + cost grouped by model, descending by cost.

  Each row also carries `sp` and `cost_per_sp` (nil when sp is 0). Model SP
  attribution is a heuristic: each work unit's points go to the model with the
  greatest total tokens among usage events matching `(work_ref, source)` —
  work units with no matching events contribute to no model.
  """
  @spec by_model(window()) :: [map()]
  def by_model(window \\ :all) do
    sp_map = Store.with_conn(fn conn -> sp_by_model_attributed(conn, window) end)

    window
    |> breakdown("model")
    |> Enum.map(fn row ->
      sp = Map.get(sp_map, row.key, 0.0)

      row
      |> Map.put(:sp, sp)
      |> Map.put(:cost_per_sp, if(sp > 0, do: Float.round(row.cost_usd / sp, 2), else: nil))
    end)
  end

  @doc """
  Attributed tokens + cost grouped by source (fleet), with `sp` per row.

  SP is attributed by **work-unit source**, not by harness — today all work
  units are crew WIs, so transcript sources (claude/codex) honestly show 0 SP
  until interactive/push sources start registering work units.
  """
  @spec by_source(window()) :: [map()]
  def by_source(window \\ :all) do
    sp_map = Store.with_conn(fn conn -> sp_by_group(conn, window, :source) end)

    window
    |> breakdown("source")
    |> Enum.map(fn row -> Map.put(row, :sp, Map.get(sp_map, row.key, 0.0)) end)
  end

  @doc """
  Attributed tokens + cost grouped by tag (joins `usage_event_tags`). A
  multi-tagged event counts under EACH of its tags, so the column sum can exceed
  the fleet total — the dashboard states this.
  """
  @spec by_tag(window()) :: [map()]
  def by_tag(window \\ :all) do
    Store.with_conn(fn conn ->
      rates = Store.all_model_rates(conn)
      {clause, binds} = window_clause("e.ts", window)
      sp_map = sp_by_group(conn, window, :tag)

      conn
      |> aggregate_by_tag(rates, clause, binds)
      |> Enum.map(fn g ->
        %{
          key: g.key,
          tokens: g.tokens,
          cost_usd: Float.round(g.cost, 2),
          cache_hit_ratio: Float.round(cache_ratio(g), 4),
          sp: Map.get(sp_map, g.key, 0.0)
        }
      end)
      |> Enum.sort_by(& &1.cost_usd, :desc)
    end)
  end

  @doc """
  One row per calendar day across the window (gaps zero-filled): raw
  `tokens`/`cost`/`sp` plus the `billable`/`cached` token split (cached =
  prompt-cache reads; billable = everything else). `tokens_per_sp` and
  `cost_per_sp` are computed over a TRAILING 7-day sum — daily zero-SP days
  don't spike the ratio — and are nil when the trailing SP sum is 0. With a
  tag, every component is tag-scoped like `fleet_summary/2`.
  """
  @spec daily_series(window(), String.t() | nil) :: [map()]
  def daily_series(window \\ :all, tag \\ nil) do
    Store.with_conn(fn conn ->
      rates = Store.all_model_rates(conn)

      usage_by_day = daily_usage(conn, rates, window, tag)
      sp_by_day = daily_sp(conn, window, tag)

      case day_range(window, Map.keys(usage_by_day) ++ Map.keys(sp_by_day)) do
        nil ->
          []

        range ->
          days = Enum.map(range, &Date.to_iso8601/1)

          raw =
            Enum.map(days, fn day ->
              u = Map.get(usage_by_day, day, %{tokens: 0, cost: 0.0, cache_read: 0})

              %{
                date: day,
                tokens: u.tokens,
                cost: Float.round(u.cost, 2),
                sp: Map.get(sp_by_day, day, 0.0),
                billable: u.tokens - u.cache_read,
                cached: u.cache_read
              }
            end)

          trailing_ratios(raw)
      end
    end)
  end

  @doc "Distinct tags present in `usage_event_tags`, sorted (for the tag filter)."
  @spec distinct_tags() :: [String.t()]
  def distinct_tags do
    Store.with_conn(fn conn ->
      conn
      |> Sqlite.query!("SELECT DISTINCT tag FROM usage_event_tags ORDER BY tag")
      |> List.flatten()
    end)
  end

  @doc """
  Per-adapter coverage: last-scan time (from `ingest_offsets`) and an item count
  (files/sessions tracked for transcript adapters, work_units for skeleton-crew).
  """
  @spec coverage() :: [map()]
  def coverage do
    Store.with_conn(fn conn ->
      work_units = Store.count_work_units(conn)

      Enum.map(
        [
          {"claude", :cursors},
          {"codex", :cursors},
          {"skeleton-crew", {:const, work_units}},
          {"litellm", :cursors}
        ],
        fn {source, kind} ->
          offsets = Store.offsets_for(conn, source)
          last_scan = Map.get(offsets, "last_scan_at")

          items =
            case kind do
              :cursors -> offsets |> Map.drop(["last_scan_at", "last_event_id"]) |> map_size()
              {:const, n} -> n
            end

          %{source: source, last_scan_at: last_scan, items: items}
        end
      )
    end)
  end

  @doc "Total usage_events + work_units rows (page footer / sanity)."
  @spec totals() :: %{usage_events: non_neg_integer(), work_units: non_neg_integer()}
  def totals do
    Store.with_conn(fn conn ->
      %{usage_events: Store.count_usage_events(conn), work_units: Store.count_work_units(conn)}
    end)
  end

  # -------------------------------------------------------------------
  # Internals
  # -------------------------------------------------------------------

  defp breakdown(window, group_col) do
    Store.with_conn(fn conn ->
      rates = Store.all_model_rates(conn)
      {clause, binds} = window_clause("ts", window)

      conn
      |> aggregate(rates, clause, binds, group_col)
      |> Enum.map(fn g ->
        %{
          key: g.key,
          tokens: g.tokens,
          cost_usd: Float.round(g.cost, 2),
          cache_hit_ratio: Float.round(cache_ratio(g), 4)
        }
      end)
      |> Enum.sort_by(& &1.cost_usd, :desc)
    end)
  end

  # Column expression (parameterized by table alias) shared by every aggregate.
  defp sum_cols(a) do
    """
    SUM(CASE WHEN #{a}cost_usd_reported IS NULL THEN #{a}input_tokens ELSE 0 END),
    SUM(CASE WHEN #{a}cost_usd_reported IS NULL THEN #{a}output_tokens ELSE 0 END),
    SUM(CASE WHEN #{a}cost_usd_reported IS NULL THEN #{a}cache_read_tokens ELSE 0 END),
    SUM(CASE WHEN #{a}cost_usd_reported IS NULL THEN #{a}cache_write_tokens ELSE 0 END),
    SUM(CASE WHEN #{a}cost_usd_reported IS NULL THEN #{a}reasoning_tokens ELSE 0 END),
    COALESCE(SUM(#{a}cost_usd_reported), 0),
    SUM(#{a}input_tokens + #{a}output_tokens + #{a}cache_read_tokens + #{a}cache_write_tokens + #{a}reasoning_tokens),
    SUM(#{a}input_tokens),
    SUM(#{a}cache_read_tokens)
    """
  end

  # Single-group total, optionally scoped to a tag (join usage_event_tags).
  defp total_aggregate(conn, rates, window, nil) do
    {clause, binds} = window_clause("ts", window)
    aggregate(conn, rates, clause, binds, "'all'")
  end

  defp total_aggregate(conn, rates, window, tag) do
    {clause, binds} = window_clause("e.ts", window)
    where = join_where(clause, "t.tag = ?")

    sql = """
    SELECT 'all' AS grp, e.model, #{sum_cols("e.")}
    FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
    #{where}
    GROUP BY grp, e.model
    """

    fold_rows(conn, sql, [tag | binds], rates)
  end

  # by_tag: group by tag (multi-tag → an event counts under each of its tags).
  defp aggregate_by_tag(conn, rates, clause, binds) do
    sql = """
    SELECT t.tag AS grp, e.model, #{sum_cols("e.")}
    FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
    #{clause}
    GROUP BY grp, e.model
    """

    fold_rows(conn, sql, binds, rates)
  end

  # Aggregate usage_events by `group_col` (+ model, so we can price null-reported
  # rows per model), honoring cost_usd_reported precedence. Returns a list of
  # per-group maps folded across models.
  defp aggregate(conn, rates, clause, binds, group_col) do
    sql = """
    SELECT #{group_col} AS grp, model, #{sum_cols("")}
    FROM usage_events
    #{clause}
    GROUP BY grp, model
    """

    fold_rows(conn, sql, binds, rates)
  end

  # Combine an existing window clause (WHERE ... / "") with an extra predicate.
  defp join_where("", pred), do: "WHERE #{pred}"
  defp join_where("WHERE " <> rest, pred), do: "WHERE #{pred} AND #{rest}"

  defp fold_rows(conn, sql, binds, rates) do
    conn
    |> Sqlite.query!(sql, binds)
    |> Enum.reduce(%{}, fn [grp, model, i, o, cr, cw, r, reported, tokens_all, in_all, cr_all],
                           acc ->
      priced =
        Blackbox.Rates.cost_from_rates(Blackbox.Rates.match(rates, model || ""), %{
          input_tokens: i,
          output_tokens: o,
          cache_read_tokens: cr,
          cache_write_tokens: cw,
          reasoning_tokens: r
        })

      cost = priced + (reported || 0.0)
      key = grp || "unknown"

      Map.update(
        acc,
        key,
        %{
          key: key,
          tokens: tokens_all || 0,
          cost: cost,
          input: in_all || 0,
          cache_read: cr_all || 0
        },
        fn g ->
          %{
            g
            | tokens: g.tokens + (tokens_all || 0),
              cost: g.cost + cost,
              input: g.input + (in_all || 0),
              cache_read: g.cache_read + (cr_all || 0)
          }
        end
      )
    end)
    |> Map.values()
  end

  # SP grouped by work-unit source or tag, for the breakdown tables.
  defp sp_by_group(conn, window, :source) do
    {clause, binds} = window_clause("delivered_at", window)

    conn
    |> Sqlite.query!(
      "SELECT source, COALESCE(SUM(points), 0) FROM work_units #{clause} GROUP BY source",
      binds
    )
    |> Map.new(fn [k, sp] -> {k, (sp || 0) * 1.0} end)
  end

  defp sp_by_group(conn, window, :tag) do
    {clause, binds} = window_clause("w.delivered_at", window)

    conn
    |> Sqlite.query!(
      """
      SELECT wt.tag, COALESCE(SUM(w.points), 0)
      FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
      #{clause}
      GROUP BY wt.tag
      """,
      binds
    )
    |> Map.new(fn [k, sp] -> {k, (sp || 0) * 1.0} end)
  end

  # Attribute each work unit's points to the model with the most tokens among
  # usage events matching (work_ref, source). Returns %{model => sp}.
  defp sp_by_model_attributed(conn, window) do
    {clause, binds} = window_clause("w.delivered_at", window)

    conn
    |> Sqlite.query!(
      """
      SELECT w.id, w.points, e.model,
             SUM(e.input_tokens + e.output_tokens + e.cache_read_tokens +
                 e.cache_write_tokens + e.reasoning_tokens) AS tok
      FROM work_units w
      JOIN usage_events e ON e.work_ref = w.ref AND e.source = w.source
      #{join_where(clause, "e.model IS NOT NULL")}
      GROUP BY w.id, e.model
      """,
      binds
    )
    |> Enum.group_by(fn [id | _] -> id end)
    |> Enum.reduce(%{}, fn {_id, rows}, acc ->
      [_id, points, model, _tok] = Enum.max_by(rows, fn [_, _, _, tok] -> tok || 0 end)
      Map.update(acc, model, (points || 0) * 1.0, &(&1 + (points || 0)))
    end)
  end

  # Per-day usage: fold the per-day-per-model aggregate through the pricer.
  defp daily_usage(conn, rates, window, nil) do
    {clause, binds} = window_clause("ts", window)

    sql = """
    SELECT substr(ts, 1, 10) AS grp, model, #{sum_cols("")}
    FROM usage_events
    #{clause}
    GROUP BY grp, model
    """

    conn |> fold_rows(sql, binds, rates) |> Map.new(&{&1.key, &1})
  end

  defp daily_usage(conn, rates, window, tag) do
    {clause, binds} = window_clause("e.ts", window)

    sql = """
    SELECT substr(e.ts, 1, 10) AS grp, e.model, #{sum_cols("e.")}
    FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
    #{join_where(clause, "t.tag = ?")}
    GROUP BY grp, e.model
    """

    conn |> fold_rows(sql, [tag | binds], rates) |> Map.new(&{&1.key, &1})
  end

  defp daily_sp(conn, window, nil) do
    {clause, binds} = window_clause("delivered_at", window)

    conn
    |> Sqlite.query!(
      """
      SELECT substr(delivered_at, 1, 10), COALESCE(SUM(points), 0)
      FROM work_units
      #{join_where(clause, "delivered_at IS NOT NULL")}
      GROUP BY 1
      """,
      binds
    )
    |> Map.new(fn [d, sp] -> {d, (sp || 0) * 1.0} end)
  end

  defp daily_sp(conn, window, tag) do
    {clause, binds} = window_clause("w.delivered_at", window)

    conn
    |> Sqlite.query!(
      """
      SELECT substr(w.delivered_at, 1, 10), COALESCE(SUM(w.points), 0)
      FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
      #{join_where(clause, "wt.tag = ? AND w.delivered_at IS NOT NULL")}
      GROUP BY 1
      """,
      [tag | binds]
    )
    |> Map.new(fn [d, sp] -> {d, (sp || 0) * 1.0} end)
  end

  # Continuous day range for the series: a rolling window ends today; :all
  # spans the observed data.
  defp day_range(days, _observed) when is_integer(days) do
    today = Date.utc_today()
    Date.range(Date.add(today, -(days - 1)), today)
  end

  defp day_range(:all, []), do: nil

  defp day_range(:all, observed) do
    dates = observed |> Enum.map(&Date.from_iso8601!/1)
    Date.range(Enum.min(dates, Date), Enum.max(dates, Date))
  end

  # tokens/SP + $/SP over a trailing 7-day window per row (nil when the
  # trailing SP sum is 0).
  defp trailing_ratios(rows) do
    rows
    |> Enum.with_index()
    |> Enum.map(fn {row, i} ->
      trail = rows |> Enum.slice(max(i - 6, 0)..i)
      tok7 = trail |> Enum.map(& &1.tokens) |> Enum.sum()
      cost7 = trail |> Enum.map(& &1.cost) |> Enum.sum()
      sp7 = trail |> Enum.map(& &1.sp) |> Enum.sum()

      ratios =
        if sp7 > 0 do
          %{tokens_per_sp: round(tok7 / sp7), cost_per_sp: Float.round(cost7 / sp7, 2)}
        else
          %{tokens_per_sp: nil, cost_per_sp: nil}
        end

      Map.merge(row, ratios)
    end)
  end

  defp sp_delivered(conn, window, nil) do
    {clause, binds} = window_clause("delivered_at", window)

    [[sp, days]] =
      Sqlite.query!(
        conn,
        "SELECT COALESCE(SUM(points), 0), COUNT(DISTINCT substr(delivered_at, 1, 10)) FROM work_units #{clause}",
        binds
      )

    {sp * 1.0, days || 0}
  end

  defp sp_delivered(conn, window, tag) do
    {clause, binds} = window_clause("w.delivered_at", window)
    where = join_where(clause, "wt.tag = ?")

    [[sp, days]] =
      Sqlite.query!(
        conn,
        """
        SELECT COALESCE(SUM(w.points), 0), COUNT(DISTINCT substr(w.delivered_at, 1, 10))
        FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
        #{where}
        """,
        [tag | binds]
      )

    {sp * 1.0, days || 0}
  end

  defp effective_days(conn, :all, nil) do
    case Sqlite.query!(conn, "SELECT MIN(delivered_at), MAX(delivered_at) FROM work_units", []) do
      [[min_at, max_at]] when is_binary(min_at) and is_binary(max_at) ->
        with {:ok, d1, _} <- DateTime.from_iso8601(min_at),
             {:ok, d2, _} <- DateTime.from_iso8601(max_at) do
          max(DateTime.diff(d2, d1, :day) + 1, 1)
        else
          _ -> 1
        end

      _ ->
        1
    end
  end

  # Tag-scoped :all → span of that tag's delivered work units.
  defp effective_days(conn, :all, tag) do
    case Sqlite.query!(
           conn,
           """
           SELECT MIN(w.delivered_at), MAX(w.delivered_at)
           FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
           WHERE wt.tag = ?
           """,
           [tag]
         ) do
      [[min_at, max_at]] when is_binary(min_at) and is_binary(max_at) ->
        with {:ok, d1, _} <- DateTime.from_iso8601(min_at),
             {:ok, d2, _} <- DateTime.from_iso8601(max_at) do
          max(DateTime.diff(d2, d1, :day) + 1, 1)
        else
          _ -> 1
        end

      _ ->
        1
    end
  end

  defp effective_days(_conn, days, _tag) when is_integer(days), do: max(days, 1)

  # ts / delivered_at are ISO8601 UTC (Z) strings — lexicographically sortable,
  # so a string `>=` cutoff is a valid time filter.
  defp window_clause(_col, :all), do: {"", []}

  defp window_clause(col, days) when is_integer(days) do
    cutoff =
      DateTime.utc_now()
      |> DateTime.add(-days * 86_400, :second)
      |> DateTime.to_iso8601()

    {"WHERE #{col} >= ?", [cutoff]}
  end

  defp cache_ratio(%{input: input, cache_read: cache_read}) do
    denom = input + cache_read
    if denom > 0, do: cache_read / denom, else: 0.0
  end

  defp cache_ratio(_), do: 0.0

  defp zero_group, do: %{key: "all", tokens: 0, cost: 0.0, input: 0, cache_read: 0}

  defp safe_div(_n, d) when d in [0, 0.0], do: 0.0
  defp safe_div(n, d), do: n / d
end
