defmodule Blackbox.Usage do
  @moduledoc """
  Read-only view over skeleton-crew's native usage meter table
  (`usage_messages` in events.db).

  Skeleton-crew's `Crew.UsageMeter` GenServer scans Claude/Codex transcripts
  and writes one deduped row per assistant message. Blackbox NEVER writes or
  scans — it only reads the aggregations. Same return shapes as
  `Crew.UsageMeter` so the ported LedgerLive helpers are unchanged.

  All reads go through `Blackbox.DB.with_conn` (read-only). When the
  `usage_messages` table is absent (a cold events.db that predates the meter),
  reads degrade to zeroed shapes rather than raising.
  """

  @doc """
  Claude per-day series (`[%{date, billable_tokens, cache_read_tokens,
  work_tokens, cost_usd}]`), ascending by day.
  """
  @spec claude_daily(pos_integer()) :: [map()]
  def claude_daily(days \\ 3650), do: vendor_daily("claude", days)

  @doc "Codex per-day series (same shape as `claude_daily/1`)."
  @spec codex_daily(pos_integer()) :: [map()]
  def codex_daily(days \\ 3650), do: vendor_daily("codex", days)

  @doc """
  Normalized lane aggregate for the trailing `days`: `pipeline`, `admiral`,
  `interactive` (each `%{billable, work, cache_read, cost}`), plus a derived
  `total` (their field-wise sum). Lanes reconcile by construction.
  """
  @spec window(pos_integer()) :: %{
          pipeline: map(),
          admiral: map(),
          interactive: map(),
          total: map()
        }
  def window(days \\ 14) do
    totals = lane_totals(since_day(days))
    pipeline = Map.get(totals, "pipeline", zero_lane())
    admiral = Map.get(totals, "admiral", zero_lane())
    interactive = Map.get(totals, "interactive", zero_lane())

    %{
      pipeline: pipeline,
      admiral: admiral,
      interactive: interactive,
      total: sum_lanes([pipeline, admiral, interactive])
    }
  end

  @doc """
  All-time Codex totals in the shape the ledger's all-time Codex tile expects.
  """
  @spec codex_alltime() :: map()
  def codex_alltime do
    totals = vendor_totals("1970-01-01")

    c =
      Map.get(totals, "codex", %{billable: 0, cost: 0.0, first_day: nil, last_day: nil, days: 0})

    %{
      total_cost_usd_alltime: c.cost,
      total_tokens_alltime: c.billable,
      first_seen_date: c.first_day,
      last_seen_date: c.last_day,
      days_seen: c.days
    }
  end

  # ---------------------------------------------------------------------
  # Read SQL (ported from Crew.UsageMeter.Store — read side only)
  # ---------------------------------------------------------------------

  defp vendor_daily(vendor, days) do
    vendor_daily_rows(since_day(days))
    |> Enum.filter(&(&1.vendor == vendor))
    |> Enum.map(fn d ->
      %{
        date: d.day,
        billable_tokens: d.billable,
        cache_read_tokens: d.cache_read,
        work_tokens: d.work,
        cost_usd: d.cost
      }
    end)
  end

  defp lane_totals(since_day) do
    sql = """
    SELECT lane,
           SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens),
           SUM(input_tokens + output_tokens + cache_creation_tokens),
           SUM(cache_read_tokens),
           SUM(cost_usd)
    FROM usage_messages WHERE day >= ? GROUP BY lane
    """

    case query(sql, [since_day]) do
      {:ok, rows} ->
        Map.new(rows, fn [lane, billable, work, cache_read, cost] ->
          {lane,
           %{
             billable: billable || 0,
             work: work || 0,
             cache_read: cache_read || 0,
             cost: cost || 0.0
           }}
        end)

      _ ->
        %{}
    end
  end

  defp vendor_daily_rows(since_day) do
    sql = """
    SELECT day, vendor,
           SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens),
           SUM(input_tokens + output_tokens + cache_creation_tokens),
           SUM(cache_read_tokens),
           SUM(cost_usd)
    FROM usage_messages WHERE day >= ? AND vendor IS NOT NULL
    GROUP BY day, vendor ORDER BY day
    """

    case query(sql, [since_day]) do
      {:ok, rows} ->
        Enum.map(rows, fn [day, vendor, billable, work, cache_read, cost] ->
          %{
            day: day,
            vendor: vendor,
            billable: billable || 0,
            work: work || 0,
            cache_read: cache_read || 0,
            cost: cost || 0.0
          }
        end)

      _ ->
        []
    end
  end

  defp vendor_totals(since_day) do
    sql = """
    SELECT vendor,
           SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens),
           SUM(cost_usd),
           MIN(day), MAX(day), COUNT(DISTINCT day)
    FROM usage_messages WHERE day >= ? AND vendor IS NOT NULL
    GROUP BY vendor
    """

    case query(sql, [since_day]) do
      {:ok, rows} ->
        Map.new(rows, fn [vendor, billable, cost, first_day, last_day, days] ->
          {vendor,
           %{
             billable: billable || 0,
             cost: cost || 0.0,
             first_day: first_day,
             last_day: last_day,
             days: days || 0
           }}
        end)

      _ ->
        %{}
    end
  end

  # ---------------------------------------------------------------------
  # Helpers
  # ---------------------------------------------------------------------

  defp query(sql, bindings) do
    Blackbox.DB.with_conn(fn conn -> Blackbox.Sqlite.query!(conn, sql, bindings) end)
  end

  defp zero_lane, do: %{billable: 0, work: 0, cache_read: 0, cost: 0.0}

  defp sum_lanes(lanes) do
    Enum.reduce(lanes, zero_lane(), fn l, acc ->
      %{
        billable: acc.billable + (l[:billable] || 0),
        work: acc.work + (l[:work] || 0),
        cache_read: acc.cache_read + (l[:cache_read] || 0),
        cost: acc.cost + (l[:cost] || 0.0)
      }
    end)
  end

  defp since_day(days) do
    Date.utc_today() |> Date.add(-(days - 1)) |> Date.to_iso8601()
  end
end
