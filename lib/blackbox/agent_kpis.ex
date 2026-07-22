defmodule Blackbox.AgentKPIs do
  @moduledoc """
  Unified per-agent KPI queries.

  Ported from `Crew.Queries.AgentKPIs`. Reads the `node_executions` projection
  (cost/tokens) joined with `work_item_events` (terminal_reached for
  success/failure, node_entered for story points). All reads are read-only over
  `Blackbox.DB.path()`.

  `Crew.Terminal.classification/1` (which chains through `Crew.Outcome`) is
  inlined here as a self-contained `classification/1` so neither module has to
  be ported.

  60s `:persistent_term` cache keyed by `{fn_name, window, group_by}`.
  Windows: `:h1 | :h12 | :h24 | :d7` → hours; integers → days; else 24h.
  """

  require Logger

  alias Exqlite.Sqlite3

  @cache_ttl_ms 60_000

  @type window :: :h1 | :h12 | :h24 | :d7 | pos_integer()

  @windows %{
    h1: 1,
    h12: 12,
    h24: 24,
    d7: 24 * 7
  }

  # Outcome → class map (from Crew.Outcome.@class_by_outcome).
  @class_by_outcome %{
    "merged" => :success,
    "cluster_succeeded" => :success,
    "cluster_blocked" => :policy,
    "issue_exhausted" => :policy,
    "abandoned" => :failure,
    "killed" => :failure,
    "session_auth_failed" => :failure,
    "duration_timeout" => :failure,
    "cost_capped" => :failure,
    "escalated" => :failure,
    "api_shutdown" => :failure,
    "routing_failed" => :failure,
    "respawn_loop" => :failure,
    "escalation_exhausted" => :failure,
    "captain_stuck" => :failure,
    "captain_escalated" => :failure,
    "captain_restart_clean" => :failure,
    "captain_mistriaged" => :failure,
    "agent_noop_exhausted" => :failure,
    "decomposed" => :policy,
    "ci_infra_unstable" => :policy
  }

  # human_required-shaped outcomes — always carry final_node == "human_required"
  # on the wire; classified as :human_required regardless of their class.
  @human_required_outcomes ~w(
    cluster_blocked issue_exhausted cluster_succeeded escalation_exhausted
    captain_stuck captain_escalated captain_restart_clean captain_mistriaged
  )

  # ---------------------------------------------------------------
  # Public API
  # ---------------------------------------------------------------

  @spec tokens_per_story_point(window(), keyword()) :: map() | [map()]
  def tokens_per_story_point(window \\ :h24, opts \\ []) do
    group_by = Keyword.get(opts, :group_by, nil)

    cached({:tokens_per_sp, window, group_by}, fn -> compute_per_sp(window, group_by, :tokens) end)
  end

  @spec cost_per_story_point(window(), keyword()) :: map() | [map()]
  def cost_per_story_point(window \\ :h24, opts \\ []) do
    group_by = Keyword.get(opts, :group_by, nil)
    cached({:cost_per_sp, window, group_by}, fn -> compute_per_sp(window, group_by, :cost) end)
  end

  @spec success_rate(window(), keyword()) :: map() | [map()]
  def success_rate(window \\ :h24, opts \\ []) do
    group_by = Keyword.get(opts, :group_by, nil)
    cached({:success_rate, window, group_by}, fn -> compute_success_rate(window, group_by) end)
  end

  @spec model_distribution(window()) :: [map()]
  def model_distribution(window \\ :h24) do
    cached({:model_distribution, window, nil}, fn -> compute_model_distribution(window) end)
  end

  @spec hero_summary(window()) :: map()
  def hero_summary(window \\ :h24) do
    cached({:hero_summary, window, nil}, fn -> compute_hero_summary(window) end)
  end

  @doc "Force-clear the KPI cache. Tests use this between runs."
  @spec clear_cache() :: :ok
  def clear_cache do
    :persistent_term.erase({__MODULE__, :cache})
    :ok
  end

  @doc """
  Terminal classification — `:success | :policy | :failure | :human_required`.
  Inlined from `Crew.Terminal.classification/1` + `Crew.Outcome`.
  """
  @spec classification(map()) :: :success | :policy | :failure | :human_required
  def classification(payload) when is_map(payload) do
    case classification_from_outcome(payload) do
      :unknown -> classification_from_legacy(payload)
      c -> c
    end
  end

  def classification(_), do: :failure

  defp classification_from_outcome(payload) do
    case Map.get(payload, "outcome") || Map.get(payload, :outcome) do
      nil ->
        :unknown

      str when is_binary(str) ->
        cond do
          str in @human_required_outcomes -> :human_required
          Map.has_key?(@class_by_outcome, str) -> Map.fetch!(@class_by_outcome, str)
          true -> :unknown
        end

      atom when is_atom(atom) ->
        classification_from_outcome(Map.put(payload, "outcome", Atom.to_string(atom)))

      _ ->
        :unknown
    end
  end

  defp classification_from_legacy(payload) do
    final_node = Map.get(payload, "final_node") || Map.get(payload, :final_node)
    condition = Map.get(payload, "condition") || Map.get(payload, :condition)

    cond do
      final_node in ["docked", "merged"] -> :success
      final_node == "intake" and condition in ["bounced", "intake_bounced"] -> :policy
      final_node == "human_required" or condition == "human_required" -> :human_required
      true -> :failure
    end
  end

  # ---------------------------------------------------------------
  # Internals
  # ---------------------------------------------------------------

  defp compute_per_sp(window, group_by, kind) do
    rows = fetch_merged_with_metrics(window)
    metric_key = if kind == :cost, do: :cost_usd, else: :tokens
    rate_key = if kind == :cost, do: :cost_per_sp, else: :tokens_per_sp

    case group_by do
      :agent ->
        rows
        |> Enum.group_by(& &1.agent_type)
        |> Enum.map(fn {agent_type, group} ->
          {metric_total, sp_total} = sum_metrics(group, metric_key)
          rate = if sp_total > 0, do: metric_total / sp_total, else: 0.0

          %{}
          |> Map.put(:agent_type, agent_type || "unknown")
          |> Map.put(metric_key, metric_total)
          |> Map.put(:story_points, Float.round(sp_total, 1))
          |> Map.put(rate_key, Float.round(rate, 4))
        end)
        |> Enum.sort_by(& &1.story_points, :desc)

      _ ->
        {metric_total, sp_total} = sum_metrics(rows, metric_key)
        rate = if sp_total > 0, do: metric_total / sp_total, else: 0.0

        %{}
        |> Map.put(metric_key, metric_total)
        |> Map.put(:story_points, Float.round(sp_total, 1))
        |> Map.put(rate_key, Float.round(rate, 4))
    end
  end

  defp sum_metrics(rows, :cost_usd) do
    Enum.reduce(rows, {0.0, 0.0}, fn row, {acc_metric, acc_sp} ->
      {acc_metric + (row.cost_usd || 0.0), acc_sp + (row.story_points || 0.0)}
    end)
  end

  defp sum_metrics(rows, :tokens) do
    Enum.reduce(rows, {0, 0.0}, fn row, {acc_metric, acc_sp} ->
      tokens = (row.input_tokens || 0) + (row.output_tokens || 0)
      {acc_metric + tokens, acc_sp + (row.story_points || 0.0)}
    end)
  end

  defp compute_success_rate(window, group_by) do
    rows = fetch_terminals(window)

    by_class = fn list ->
      Enum.reduce(list, %{success: 0, failure: 0, policy: 0}, fn payload, acc ->
        case classification(payload) do
          :success -> Map.update!(acc, :success, &(&1 + 1))
          :failure -> Map.update!(acc, :failure, &(&1 + 1))
          :policy -> Map.update!(acc, :policy, &(&1 + 1))
          # :human_required is operator-intervention, not agent success/failure —
          # bucket with :policy so it's excluded from the success/failure denom.
          :human_required -> Map.update!(acc, :policy, &(&1 + 1))
        end
      end)
    end

    case group_by do
      :agent ->
        rows
        |> Enum.group_by(& &1.agent_type)
        |> Enum.map(fn {agent_type, group} ->
          counts = by_class.(Enum.map(group, & &1.payload))
          rate = success_ratio(counts)

          %{
            agent_type: agent_type || "unknown",
            success: counts.success,
            failure: counts.failure,
            policy: counts.policy,
            success_rate: rate
          }
        end)
        |> Enum.sort_by(& &1.success_rate, :desc)

      _ ->
        counts = by_class.(Enum.map(rows, & &1.payload))
        Map.merge(counts, %{success_rate: success_ratio(counts)})
    end
  end

  defp success_ratio(%{success: s, failure: f}) when s + f > 0 do
    Float.round(s / (s + f), 4)
  end

  defp success_ratio(_), do: 0.0

  defp compute_model_distribution(window) do
    cutoff = window_cutoff(window)
    path = db_path()

    query!(path, fn conn ->
      sql = """
      SELECT COALESCE(model, 'unknown') AS model,
             COUNT(*) AS count,
             COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
             COALESCE(SUM(input_tokens) + SUM(output_tokens), 0) AS total_tokens
      FROM node_executions
      WHERE completed_at >= ?
      GROUP BY COALESCE(model, 'unknown')
      ORDER BY total_cost_usd DESC
      """

      rows = run_select(conn, sql, [cutoff])

      total_cost =
        rows
        |> Enum.map(fn [_, _, cost, _] -> cost end)
        |> Enum.sum()

      Enum.map(rows, fn [model, count, cost, tokens] ->
        share = if total_cost > 0, do: cost / total_cost, else: 0.0

        %{
          model: model,
          count: count,
          total_cost_usd: cost,
          total_tokens: tokens,
          cost_share: Float.round(share, 4)
        }
      end)
    end)
  end

  defp compute_hero_summary(window) do
    %{
      tokens_per_sp: tokens_per_story_point(window),
      cost_per_sp: cost_per_story_point(window),
      success_rate: success_rate(window),
      model_distribution: model_distribution(window)
    }
  end

  # ---------------------------------------------------------------
  # SQL helpers
  # ---------------------------------------------------------------

  defp fetch_merged_with_metrics(window) do
    cutoff = window_cutoff(window)
    path = db_path()

    query!(path, fn conn ->
      sql = """
      WITH merged AS (
        SELECT work_item_id, MAX(repo_id) AS repo_id, MAX(created_at) AS merged_at
        FROM work_item_events
        WHERE event_type='terminal_reached'
          AND node_id='merged'
          AND created_at >= ?
        GROUP BY work_item_id
      ),
      body AS (
        SELECT e1.work_item_id,
               json_extract(e1.payload_json,'$.ctx.issue_body') AS issue_body,
               json_extract(e1.payload_json,'$.ctx.effort') AS effort
        FROM work_item_events e1
        WHERE e1.event_type='node_entered'
          AND e1.work_item_id IN (SELECT work_item_id FROM merged)
          AND json_extract(e1.payload_json,'$.ctx.issue_body') IS NOT NULL
          AND e1.id = (
            SELECT MAX(e2.id) FROM work_item_events e2
            WHERE e2.work_item_id = e1.work_item_id
              AND e2.event_type='node_entered'
              AND json_extract(e2.payload_json,'$.ctx.issue_body') IS NOT NULL
          )
      ),
      impl_dedup AS (
        SELECT work_item_id, node_id,
               json_extract(payload_json,'$.model') AS model,
               MAX(CAST(json_extract(payload_json,'$.input_tokens') AS INTEGER)) AS input_tokens,
               MAX(CAST(json_extract(payload_json,'$.output_tokens') AS INTEGER)) AS output_tokens,
               MAX(CAST(json_extract(payload_json,'$.cost_usd') AS REAL)) AS cost_usd,
               MAX(json_extract(payload_json,'$.agent_type')) AS agent_type
        FROM work_item_events
        WHERE event_type='cost_synced'
          AND node_id='implementing'
          AND work_item_id IN (SELECT work_item_id FROM merged)
          AND json_extract(payload_json,'$.model') IS NOT NULL
        GROUP BY work_item_id, node_id, model
      ),
      impl_tokens AS (
        SELECT work_item_id,
               COALESCE(SUM(input_tokens), 0) AS input_tokens,
               COALESCE(SUM(output_tokens), 0) AS output_tokens,
               COALESCE(SUM(cost_usd), 0) AS cost_usd,
               MAX(agent_type) AS agent_type,
               MAX(model) AS model
        FROM impl_dedup
        GROUP BY work_item_id
      )
      SELECT m.work_item_id,
             m.repo_id,
             b.issue_body,
             b.effort,
             COALESCE(it.input_tokens, 0),
             COALESCE(it.output_tokens, 0),
             COALESCE(it.cost_usd, 0),
             it.agent_type,
             it.model
      FROM merged m
      LEFT JOIN body b ON b.work_item_id = m.work_item_id
      LEFT JOIN impl_tokens it ON it.work_item_id = m.work_item_id
      """

      run_select(conn, sql, [cutoff])
      |> Enum.map(fn [wi, repo, body, effort, input, output, cost, agent_type, model] ->
        %{
          work_item_id: wi,
          repo_id: repo,
          input_tokens: input,
          output_tokens: output,
          cost_usd: cost,
          agent_type: agent_type,
          model: model,
          story_points: Blackbox.StoryPoints.parse_points(body, effort)
        }
      end)
      |> Enum.reject(&is_nil(&1.story_points))
    end)
  end

  defp fetch_terminals(window) do
    cutoff = window_cutoff(window)
    path = db_path()

    query!(path, fn conn ->
      sql = """
      SELECT t.work_item_id, t.payload_json,
             (SELECT MAX(agent_type) FROM node_executions WHERE work_item_id = t.work_item_id)
      FROM work_item_events t
      WHERE t.event_type='terminal_reached'
        AND t.created_at >= ?
      """

      run_select(conn, sql, [cutoff])
      |> Enum.map(fn [wi, payload_json, agent_type] ->
        %{
          work_item_id: wi,
          payload: Jason.decode!(payload_json),
          agent_type: agent_type
        }
      end)
    end)
  end

  defp window_cutoff(window) when is_integer(window) and window > 0 do
    DateTime.utc_now()
    |> DateTime.add(-window * 86_400, :second)
    |> DateTime.to_iso8601()
  end

  defp window_cutoff(window) do
    hours = Map.get(@windows, window, 24)

    DateTime.utc_now()
    |> DateTime.add(-hours * 3600, :second)
    |> DateTime.to_iso8601()
  end

  defp db_path, do: Blackbox.DB.path()

  defp query!(nil, _fun), do: []

  defp query!(path, fun) do
    if File.exists?(path) do
      # Read-only: blackbox never writes the events.db.
      {:ok, conn} = Sqlite3.open(path, mode: :readonly)

      try do
        fun.(conn)
      after
        Sqlite3.close(conn)
      end
    else
      []
    end
  end

  defp run_select(conn, sql, params) do
    {:ok, stmt} = Sqlite3.prepare(conn, sql)
    :ok = Sqlite3.bind(stmt, params)
    rows = drain(conn, stmt, [])
    :ok = Sqlite3.release(conn, stmt)
    rows
  end

  defp drain(conn, stmt, acc) do
    case Sqlite3.step(conn, stmt) do
      {:row, row} -> drain(conn, stmt, [row | acc])
      :done -> Enum.reverse(acc)
    end
  end

  defp cached(key, fun) do
    cache = :persistent_term.get({__MODULE__, :cache}, %{})
    now = System.system_time(:millisecond)

    case Map.get(cache, key) do
      {value, cached_at} when now - cached_at < @cache_ttl_ms ->
        value

      _ ->
        value = fun.()
        new_cache = Map.put(cache, key, {value, now})
        :persistent_term.put({__MODULE__, :cache}, new_cache)
        value
    end
  end
end
