defmodule Blackbox.StoryPoints do
  @moduledoc """
  Pipeline throughput in story points / hour.

  Ported from `Crew.StoryPointsStats`. Pulls every WI that hit
  `terminal_reached` at `node_id=merged` in the rolling window, joins each to
  the most recent `node_entered` event with a non-null `ctx.issue_body`, then
  extracts a story point estimate via two paths in priority order:

    1. Issue body markdown — matches `**N SP**` or `**Points:** N`.
    2. `ctx.effort` label — fallback (low=1 / small=2 / medium=3 / high=5 /
       xhigh=8).

  Stateless, cached in `:persistent_term` for 60 seconds. Reads
  `Blackbox.DB.path()` directly (read-only over skeleton-crew's events.db).
  """

  require Logger
  alias Exqlite.Sqlite3

  @cache_ttl_ms 60_000

  @effort_to_sp %{
    "low" => 1.0,
    "xs" => 1.0,
    "small" => 2.0,
    "s" => 2.0,
    "medium" => 3.0,
    "m" => 3.0,
    "high" => 5.0,
    "l" => 5.0,
    "xhigh" => 8.0,
    "xl" => 8.0
  }

  @type window :: %{
          hours: number(),
          merges: non_neg_integer(),
          story_points: float(),
          sp_per_hour: float(),
          wi_per_hour: float(),
          unknown_pts: non_neg_integer()
        }

  @type summary :: %{
          last_1h: window(),
          last_12h: window(),
          last_24h: window()
        }

  @spec summary() :: summary()
  def summary do
    cached = :persistent_term.get({__MODULE__, :cache}, nil)
    cached_at = :persistent_term.get({__MODULE__, :cached_at}, 0)
    now = System.system_time(:millisecond)

    if cached != nil and now - cached_at < @cache_ttl_ms do
      cached
    else
      fresh = build_summary()
      :persistent_term.put({__MODULE__, :cache}, fresh)
      :persistent_term.put({__MODULE__, :cached_at}, now)
      fresh
    end
  end

  @doc "Force-clears the cache. Used by tests."
  @spec clear_cache() :: :ok
  def clear_cache do
    :persistent_term.erase({__MODULE__, :cache})
    :persistent_term.erase({__MODULE__, :cached_at})
    :persistent_term.erase({__MODULE__, :daily_cache})
    :ok
  end

  @type day_breakdown :: %{
          date_iso: String.t(),
          merges: non_neg_integer(),
          story_points: float(),
          unknown_pts: non_neg_integer()
        }

  @spec daily_breakdown(pos_integer()) :: [day_breakdown()]
  def daily_breakdown(days) when is_integer(days) and days > 0 do
    cache_map = :persistent_term.get({__MODULE__, :daily_cache}, %{})
    entry = Map.get(cache_map, days)
    now = System.system_time(:millisecond)

    case entry do
      %{result: result, cached_at: at} when now - at < @cache_ttl_ms ->
        result

      _ ->
        fresh = build_daily_breakdown(days)
        new_map = Map.put(cache_map, days, %{result: fresh, cached_at: now})
        :persistent_term.put({__MODULE__, :daily_cache}, new_map)
        fresh
    end
  end

  defp build_daily_breakdown(days) do
    rows = fetch_merged_with_ctx_safe()

    by_day =
      Enum.reduce(rows, %{}, fn {merged_at_ms, body, effort, _wi}, acc ->
        date_iso = ms_to_date_iso(merged_at_ms)
        pts = parse_points(body, effort)

        Map.update(
          acc,
          date_iso,
          %{merges: 1, story_points: pts || 0.0, unknown_pts: if(pts, do: 0, else: 1)},
          fn current ->
            %{
              merges: current.merges + 1,
              story_points: current.story_points + (pts || 0.0),
              unknown_pts: current.unknown_pts + if(pts, do: 0, else: 1)
            }
          end
        )
      end)

    today = Date.utc_today()

    for offset <- (days - 1)..0//-1 do
      d = Date.add(today, -offset)
      iso = Date.to_iso8601(d)

      stats = Map.get(by_day, iso, %{merges: 0, story_points: 0.0, unknown_pts: 0})

      %{
        date_iso: iso,
        merges: stats.merges,
        story_points: Float.round(stats.story_points, 1),
        unknown_pts: stats.unknown_pts
      }
    end
  end

  defp ms_to_date_iso(ms) when is_integer(ms) and ms > 0 do
    ms |> DateTime.from_unix!(:millisecond) |> DateTime.to_date() |> Date.to_iso8601()
  end

  defp ms_to_date_iso(_), do: ""

  @doc """
  Extracts story-point estimate from an issue body and/or effort label.
  Returns a float SP, or `nil` if neither source matches. Body matches take
  priority. Must never raise.
  """
  @spec parse_points(String.t() | nil, String.t() | nil) :: float() | nil
  def parse_points(body, effort) do
    parse_body(body) || parse_effort(effort)
  end

  defp parse_body(nil), do: nil

  defp parse_body(body) when is_binary(body) do
    cond do
      m = Regex.run(~r/\*\*(\d+(?:\.\d+)?)\s*SP\*\*/i, body) ->
        elem(Float.parse(Enum.at(m, 1)), 0)

      m = Regex.run(~r/\*\*Points:\*\*\s*(\d+(?:\.\d+)?)/i, body) ->
        elem(Float.parse(Enum.at(m, 1)), 0)

      true ->
        nil
    end
  end

  defp parse_body(_), do: nil

  defp parse_effort(nil), do: nil

  defp parse_effort(effort) when is_binary(effort) do
    Map.get(@effort_to_sp, String.downcase(effort))
  end

  defp parse_effort(_), do: nil

  defp build_summary do
    rows = fetch_merged_with_ctx_safe()

    %{
      last_1h: window_stats(rows, 1),
      last_12h: window_stats(rows, 12),
      last_24h: window_stats(rows, 24)
    }
  end

  defp window_stats(rows, hours) do
    cutoff_ms = System.system_time(:millisecond) - hours * 3_600_000
    in_window = Enum.filter(rows, fn {merged_at_ms, _, _, _} -> merged_at_ms >= cutoff_ms end)

    {sp, unknown} =
      Enum.reduce(in_window, {0.0, 0}, fn {_, body, effort, _}, {sp_acc, unk_acc} ->
        case parse_points(body, effort) do
          nil -> {sp_acc, unk_acc + 1}
          n when is_number(n) -> {sp_acc + n, unk_acc}
        end
      end)

    merges = length(in_window)

    %{
      hours: hours,
      merges: merges,
      story_points: Float.round(sp, 1),
      sp_per_hour: Float.round(sp / hours, 2),
      wi_per_hour: Float.round(merges / hours, 2),
      unknown_pts: unknown
    }
  end

  defp fetch_merged_with_ctx_safe do
    try do
      fetch_merged_with_ctx()
    rescue
      e ->
        Logger.warning("StoryPoints fetch failed: #{inspect(e)}")
        []
    end
  end

  defp fetch_merged_with_ctx do
    path = Blackbox.DB.path()

    cond do
      path == nil -> []
      not File.exists?(path) -> []
      true -> with_open_db(path, &do_fetch/1)
    end
  end

  defp do_fetch(conn) do
    sql = """
    WITH merged AS (
      SELECT work_item_id, repo_id, created_at AS merged_at
      FROM work_item_events
      WHERE event_type='terminal_reached'
        AND node_id='merged'
        AND created_at > datetime('now','-14 days')
    )
    SELECT m.merged_at,
           json_extract(e.payload_json,'$.ctx.issue_body'),
           json_extract(e.payload_json,'$.ctx.effort'),
           m.work_item_id
    FROM merged m
    JOIN work_item_events e
      ON e.work_item_id = m.work_item_id
      AND e.event_type = 'node_entered'
      AND json_extract(e.payload_json,'$.ctx.issue_body') IS NOT NULL
    GROUP BY m.work_item_id
    """

    {:ok, stmt} = Sqlite3.prepare(conn, sql)
    rows = drain(conn, stmt, [])
    :ok = Sqlite3.release(conn, stmt)

    Enum.map(rows, fn [merged_at_iso, body, effort, wi] ->
      {iso_to_ms(merged_at_iso), body, effort, wi}
    end)
  end

  defp drain(conn, stmt, acc) do
    case Sqlite3.step(conn, stmt) do
      {:row, row} -> drain(conn, stmt, [row | acc])
      :done -> Enum.reverse(acc)
    end
  end

  # Read-only: open in :readonly mode so tests and prod never write the
  # events.db through the story-points path.
  defp with_open_db(path, fun) do
    {:ok, conn} = Sqlite3.open(path, mode: :readonly)

    try do
      fun.(conn)
    after
      Sqlite3.close(conn)
    end
  end

  defp iso_to_ms(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> DateTime.to_unix(dt, :millisecond)
      _ -> 0
    end
  end

  defp iso_to_ms(_), do: 0
end
