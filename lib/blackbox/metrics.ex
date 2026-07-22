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
  """
  @spec fleet_summary(window()) :: map()
  def fleet_summary(window \\ :all) do
    Store.with_conn(fn conn ->
      rates = Store.all_model_rates(conn)
      {clause, binds} = window_clause("ts", window)

      agg = aggregate(conn, rates, clause, binds, "'all'")
      total = Enum.at(agg, 0, zero_group())

      {sp, delivered_days} = sp_delivered(conn, window)
      days = effective_days(conn, window)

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
        delivered_days: delivered_days
      }
    end)
  end

  @doc "Attributed tokens + cost grouped by model, descending by cost."
  @spec by_model(window()) :: [map()]
  def by_model(window \\ :all), do: breakdown(window, "model")

  @doc "Attributed tokens + cost grouped by lane."
  @spec by_lane(window()) :: [map()]
  def by_lane(window \\ :all), do: breakdown(window, "lane")

  @doc "Attributed tokens + cost grouped by source (fleet)."
  @spec by_source(window()) :: [map()]
  def by_source(window \\ :all), do: breakdown(window, "source")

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
          {"skeleton-crew", {:const, work_units}}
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

  # Aggregate usage_events by `group_col` (+ model, so we can price null-reported
  # rows per model), honoring cost_usd_reported precedence. Returns a list of
  # per-group maps folded across models.
  defp aggregate(conn, rates, clause, binds, group_col) do
    sql = """
    SELECT #{group_col} AS grp, model,
      SUM(CASE WHEN cost_usd_reported IS NULL THEN input_tokens ELSE 0 END),
      SUM(CASE WHEN cost_usd_reported IS NULL THEN output_tokens ELSE 0 END),
      SUM(CASE WHEN cost_usd_reported IS NULL THEN cache_read_tokens ELSE 0 END),
      SUM(CASE WHEN cost_usd_reported IS NULL THEN cache_write_tokens ELSE 0 END),
      SUM(CASE WHEN cost_usd_reported IS NULL THEN reasoning_tokens ELSE 0 END),
      COALESCE(SUM(cost_usd_reported), 0),
      SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + reasoning_tokens),
      SUM(input_tokens),
      SUM(cache_read_tokens)
    FROM usage_events
    #{clause}
    GROUP BY grp, model
    """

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

  defp sp_delivered(conn, window) do
    {clause, binds} = window_clause("delivered_at", window)

    [[sp, days]] =
      Sqlite.query!(
        conn,
        "SELECT COALESCE(SUM(points), 0), COUNT(DISTINCT substr(delivered_at, 1, 10)) FROM work_units #{clause}",
        binds
      )

    {sp * 1.0, days || 0}
  end

  defp effective_days(conn, :all) do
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

  defp effective_days(_conn, days) when is_integer(days), do: max(days, 1)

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
