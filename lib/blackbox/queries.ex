defmodule Blackbox.Queries do
  @moduledoc """
  Read-only queries against skeleton-crew's event-store projection tables.

  Ported from `Crew.Queries` (only the functions the Ledger + Vitals views and
  `Blackbox.IssueAttemptSummary` consume, plus their transitive helpers). Every
  read goes through `Blackbox.DB.with_conn` — a short-lived read-only WAL
  connection that never contends with skeleton-crew's live writer.

  Blackbox NEVER writes the events.db.

  Two adaptations from the source (see the port report):

    * `routing_validity/1` cannot classify against the pipeline YAML DAG (not
      ported), so it returns rows with `size: nil` and `concern: nil`.
    * `github_issue_url/2` has no repo config, so it always returns `nil`.
  """

  # Pipeline-probe globs (inlined from Crew.WorkItemIdentity).
  @pipeline_probe_repo_glob "pipeline-probe-*"
  @pipeline_probe_work_item_glob "wi-probe_*"

  @terminal_node_ids ~w(merged docked killed abandoned_by_human cleanup ci_fix_exhausted action_error human_required decomposed)

  @claude_model_prefixes ~w(claude-)
  @codex_model_prefixes ~w(gpt- o1- codex-)

  # R30 PR1 merge timestamp — the moment tier-aware routing went live.
  @tier_routing_anchor "2026-05-05T22:14:49Z"

  # Minimum per-cell sample size before a success rate is trustworthy.
  @matrix_min_reliable_n 5

  @merged_terminal_predicate """
  (CASE
     WHEN json_extract(payload_json, '$.outcome') IS NOT NULL
       THEN json_extract(payload_json, '$.outcome') = 'merged'
     WHEN json_extract(payload_json, '$.kind') IS NOT NULL
       THEN json_extract(payload_json, '$.kind') = 'merged'
     ELSE json_extract(payload_json, '$.final_node') IN ('merged', 'docked')
   END)
  """

  @size_bucket_case """
  CASE
    WHEN e.payload_json LIKE '%effort/xs%' OR e.payload_json LIKE '%size:XS%' OR e.payload_json LIKE '%size:xs%' THEN 'trivial'
    WHEN e.payload_json LIKE '%effort/s%'  OR e.payload_json LIKE '%size:S%'  OR e.payload_json LIKE '%size:s%'  THEN 'small'
    WHEN e.payload_json LIKE '%effort/m%'  OR e.payload_json LIKE '%size:M%'  OR e.payload_json LIKE '%size:m%'  THEN 'medium'
    WHEN e.payload_json LIKE '%effort/xl%' OR e.payload_json LIKE '%size:XL%' OR e.payload_json LIKE '%size:xl%' THEN 'large'
    WHEN e.payload_json LIKE '%effort/l%'  OR e.payload_json LIKE '%size:L%'  OR e.payload_json LIKE '%size:l%'  THEN 'large'
    ELSE 'unknown'
  END
  """

  # ---------------------------------------------------------------------
  # Active jobs
  # ---------------------------------------------------------------------

  @spec active_jobs(keyword()) :: [map()]
  def active_jobs(opts \\ []) do
    include_pipeline_probe? = Keyword.get(opts, :include_pipeline_probe, false)
    {probe_sql, probe_params} = active_probe_filter(include_pipeline_probe?)

    with_conn(fn conn ->
      sql = """
      SELECT s.work_item_id, s.repo_id, s.current_node_id, s.entered_node_at,
             s.artifacts_json, s.last_event_at, s.workspace_path, s.tmux_session_id,
             s.github_issue_id
      FROM work_item_status s
      LEFT JOIN work_item_visibility v ON v.work_item_id = s.work_item_id
      WHERE s.current_node_id NOT IN (#{placeholders(@terminal_node_ids)})
      #{probe_sql}
      ORDER BY s.entered_node_at DESC
      """

      conn
      |> query(sql, @terminal_node_ids ++ probe_params)
      |> Enum.map(&row_to_active_job/1)
    end)
    |> case do
      {:ok, list} -> list
      {:error, _} -> []
    end
  end

  defp active_probe_filter(true), do: {"", []}
  defp active_probe_filter(false), do: operator_visibility_filter("s", "v")

  defp operator_visibility_filter(status_alias, visibility_alias) do
    {
      """
      AND COALESCE(#{visibility_alias}.operator_visible,
        CASE
          WHEN COALESCE(#{status_alias}.work_item_id, '') GLOB ?
            OR COALESCE(#{status_alias}.repo_id, '') GLOB ?
          THEN 0
          ELSE 1
        END
      ) = 1
      """,
      [@pipeline_probe_work_item_glob, @pipeline_probe_repo_glob]
    }
  end

  # ---------------------------------------------------------------------
  # Stuck WIs (Vitals)
  # ---------------------------------------------------------------------

  @spec stuck_wis(keyword()) :: [map()]
  def stuck_wis(opts \\ []) do
    threshold_secs = Keyword.get(opts, :threshold_secs, 600)
    alert_window_secs = Keyword.get(opts, :alert_window_secs, 3600)
    include_pipeline_probe? = Keyword.get(opts, :include_pipeline_probe, false)
    {visibility_sql, visibility_params} = stale_visibility_filter(include_pipeline_probe?)

    with_conn(fn conn ->
      sql = """
      SELECT
        s.repo_id,
        s.work_item_id,
        s.current_node_id,
        CAST((julianday('now') - julianday(s.updated_at)) * 86400 AS INTEGER) AS stalled_secs,
        COALESCE((
          SELECT COUNT(*) FROM work_item_events e
          WHERE e.work_item_id = s.work_item_id
            AND e.event_type = 'patrol_alert'
            AND datetime(e.created_at) >= datetime('now', ?)
        ), 0) AS recent_alerts
      FROM work_item_status s
      LEFT JOIN work_item_visibility v ON v.work_item_id = s.work_item_id
      WHERE s.current_node_id NOT IN (#{placeholders(@terminal_node_ids)})
        #{visibility_sql}
        AND CAST((julianday('now') - julianday(s.updated_at)) * 86400 AS INTEGER) > ?
      ORDER BY stalled_secs DESC
      LIMIT 50
      """

      window_arg = "-#{alert_window_secs} seconds"

      conn
      |> query(sql, [window_arg | @terminal_node_ids] ++ visibility_params ++ [threshold_secs])
      |> Enum.map(fn [repo_id, wi, node_id, stalled, alerts] ->
        %{
          repo_id: repo_id,
          work_item_id: wi,
          current_node_id: node_id,
          stalled_secs: stalled || 0,
          recent_alerts: alerts || 0
        }
      end)
    end)
    |> case do
      {:ok, result} -> result
      _ -> []
    end
  end

  defp stale_visibility_filter(true), do: {"", []}
  defp stale_visibility_filter(false), do: operator_visibility_filter("s", "v")

  # ---------------------------------------------------------------------
  # Routing validity + stage distribution (Vitals)
  # ---------------------------------------------------------------------

  # Blackbox adaptation: without the pipeline YAML DAG we cannot classify size
  # or concern. Return the raw routing rows (size: nil, concern: nil).
  @spec routing_validity(keyword()) :: [map()]
  def routing_validity(opts \\ []) do
    within_secs = Keyword.get(opts, :within_secs, 300)

    sql = """
    SELECT ne.work_item_id, ne.repo_id,
           json_extract(ne.payload_json, '$.ctx.ab_arm'),
           json_extract(ne.payload_json, '$.ctx.model'),
           json_extract(ne.payload_json, '$.ctx.effort')
    FROM work_item_events ne
    WHERE ne.event_type = 'node_entered'
      AND ne.node_id = 'implementing'
      AND datetime(ne.created_at) > datetime('now', ?)
    ORDER BY ne.id DESC
    """

    window = "-#{within_secs} seconds"

    case raw_query(sql, [window]) do
      {:ok, rows} ->
        Enum.map(rows, fn [wi, repo, arm, model, effort] ->
          %{
            work_item_id: wi,
            repo_id: repo,
            size: nil,
            ab_arm: arm,
            model: model,
            effort: effort,
            concern: nil
          }
        end)

      _ ->
        []
    end
  end

  @spec stage_distribution(keyword()) :: [%{node_id: String.t(), count: non_neg_integer()}]
  def stage_distribution(opts \\ []) do
    limit = Keyword.get(opts, :limit, 8)

    sql = """
    SELECT node_id, COUNT(*) AS n
    FROM (
      SELECT work_item_id, node_id,
             ROW_NUMBER() OVER (PARTITION BY work_item_id ORDER BY id DESC) rn
      FROM work_item_events
      WHERE event_type = 'node_entered'
    )
    WHERE rn = 1
    GROUP BY node_id
    ORDER BY n DESC
    LIMIT ?
    """

    case raw_query(sql, [limit]) do
      {:ok, rows} -> Enum.map(rows, fn [node_id, n] -> %{node_id: node_id, count: n} end)
      _ -> []
    end
  end

  # ---------------------------------------------------------------------
  # Summaries
  # ---------------------------------------------------------------------

  @spec ledger_summary() :: map()
  def ledger_summary do
    with_conn(&build_ledger_summary/1)
    |> case do
      {:ok, summary} -> summary
      {:error, _} -> empty_ledger_summary()
    end
  end

  @spec vitals_summary() :: map()
  def vitals_summary do
    with_conn(&build_vitals_summary/1)
    |> case do
      {:ok, summary} -> summary
      {:error, _} -> empty_vitals_summary()
    end
  end

  @doc "PR Guardian stats: fix attempts, success rate."
  def pr_guardian_stats do
    with_conn(fn conn ->
      dispatched = count_events_of_type(conn, "ci_fix_dispatched")
      fixed = count_events_of_type(conn, "ci_passed")
      exhausted = count_events_of_type(conn, "ci_fix_exhausted")

      %{
        dispatched: dispatched,
        fixed: fixed,
        exhausted: exhausted,
        success_rate: if(dispatched > 0, do: Float.round(fixed / dispatched * 100, 1), else: 0.0)
      }
    end)
    |> case do
      {:ok, stats} -> stats
      _ -> %{dispatched: 0, fixed: 0, exhausted: 0, success_rate: 0.0}
    end
  end

  @doc "Decomposition stats: issues split, sub-issues created."
  def decomposition_stats do
    with_conn(fn conn ->
      decomposed = count_terminal_at(conn, "decomposed")
      sub_spawned = count_events_matching(conn, "action_completed", "%spawn_sub_issues%")

      %{
        issues_decomposed: decomposed,
        sub_issues_spawned: sub_spawned,
        avg_sub_issues:
          if(decomposed > 0, do: Float.round(sub_spawned / decomposed, 1), else: 0.0)
      }
    end)
    |> case do
      {:ok, stats} -> stats
      _ -> %{issues_decomposed: 0, sub_issues_spawned: 0, avg_sub_issues: 0.0}
    end
  end

  @doc "Event store size for monitoring (read via File.stat on the events.db)."
  def event_store_stats do
    bytes = db_size_bytes()
    %{db_size_bytes: bytes, db_size_human: format_bytes(bytes)}
  end

  defp db_size_bytes do
    path = Blackbox.DB.path()
    file_size(path) + file_size(path <> "-wal")
  rescue
    _ -> 0
  end

  defp file_size(path) do
    case File.stat(path) do
      {:ok, %{size: s}} -> s
      _ -> 0
    end
  end

  defp count_events_of_type(conn, event_type) do
    sql = "SELECT count(*) FROM work_item_events WHERE event_type = ?"

    case query(conn, sql, [event_type]) do
      [[n]] -> n
      _ -> 0
    end
  end

  defp count_terminal_at(conn, node_id) do
    sql = "SELECT count(*) FROM work_item_status WHERE current_node_id = ?"

    case query(conn, sql, [node_id]) do
      [[n]] -> n
      _ -> 0
    end
  end

  defp count_events_matching(conn, event_type, payload_pattern) do
    sql = "SELECT count(*) FROM work_item_events WHERE event_type = ? AND payload_json LIKE ?"

    case query(conn, sql, [event_type, payload_pattern]) do
      [[n]] -> n
      _ -> 0
    end
  end

  defp format_bytes(bytes) when bytes < 1024, do: "#{bytes}B"
  defp format_bytes(bytes) when bytes < 1_048_576, do: "#{Float.round(bytes / 1024, 1)}KB"
  defp format_bytes(bytes), do: "#{Float.round(bytes / 1_048_576, 1)}MB"

  # ---------------------------------------------------------------------
  # Stuck human_required lineage (Vitals)
  # ---------------------------------------------------------------------

  @spec human_required_active() :: [map()]
  def human_required_active do
    sql = """
    SELECT
      tr.work_item_id,
      tr.repo_id,
      json_extract(tr.payload_json, '$.github_issue') AS issue,
      json_extract(tr.payload_json, '$.attempt') AS attempt,
      tr.created_at
    FROM work_item_events tr
    WHERE tr.event_type = 'terminal_reached'
      AND json_extract(tr.payload_json, '$.condition') = 'human_required'
      AND NOT EXISTS (
        SELECT 1 FROM work_item_events r
        WHERE r.repo_id = tr.repo_id
          AND r.event_type = 'attempt_counter_reset'
          AND json_extract(r.payload_json, '$.github_issue') =
              json_extract(tr.payload_json, '$.github_issue')
          AND r.id > tr.id
      )
    ORDER BY tr.id DESC
    LIMIT 100
    """

    case raw_query(sql, []) do
      {:ok, rows} ->
        Enum.map(rows, fn [wi, repo, issue, attempt, occurred_at] ->
          %{
            work_item_id: wi,
            repo_id: repo,
            github_issue: parse_int(issue),
            attempt: parse_int(attempt),
            occurred_at: occurred_at
          }
        end)

      _ ->
        []
    end
  end

  @spec stuck_human_required_lineage() :: [map()]
  def stuck_human_required_lineage do
    rows = human_required_active()

    grouped =
      rows
      |> Enum.filter(& &1.github_issue)
      |> Enum.group_by(fn r -> {r.repo_id, r.github_issue} end)

    cost_index = lineage_cost_index_for(Map.keys(grouped))

    grouped
    |> Enum.map(fn {{repo_id, issue}, group} ->
      latest = Enum.max_by(group, & &1.occurred_at)
      cost = Map.get(cost_index, {repo_id, issue}, 0.0)
      age = compute_age_secs(latest.occurred_at)

      %{
        github_issue: issue,
        repo_id: repo_id,
        latest_work_item_id: latest.work_item_id,
        latest_attempt: latest.attempt,
        total_cost_usd: cost,
        age_secs: age,
        occurred_at: latest.occurred_at,
        github_url: github_issue_url(repo_id, issue)
      }
    end)
    |> Enum.sort_by(& &1.age_secs, :desc)
  end

  defp lineage_cost_index_for([]), do: %{}

  defp lineage_cost_index_for(repo_issue_pairs) do
    placeholders =
      repo_issue_pairs
      |> Enum.map(fn _ -> "(? , ?)" end)
      |> Enum.join(" OR (m.repo_id, m.issue) = ")

    pair_filter =
      if placeholders == "" do
        "1=0"
      else
        "(m.repo_id, m.issue) = " <> placeholders
      end

    bindings =
      repo_issue_pairs
      |> Enum.flat_map(fn {repo, issue} -> [repo, issue] end)

    sql = """
    WITH wi_to_issue AS (
      SELECT
        work_item_id,
        repo_id,
        CAST(github_issue_id AS INTEGER) AS issue
      FROM work_item_status
      WHERE github_issue_id IS NOT NULL
    ),
    wi_cost AS (
      SELECT
        work_item_id,
        SUM(node_max) AS cost_usd
      FROM (
        SELECT
          work_item_id,
          node_id,
          MAX(CAST(json_extract(payload_json, '$.cost_usd') AS REAL)) AS node_max
        FROM work_item_events
        WHERE event_type = 'cost_synced'
          AND json_extract(payload_json, '$.cost_usd') IS NOT NULL
        GROUP BY work_item_id, node_id
      )
      GROUP BY work_item_id
    )
    SELECT m.repo_id, m.issue, COALESCE(SUM(c.cost_usd), 0.0) AS total_cost
    FROM wi_to_issue m
    LEFT JOIN wi_cost c ON c.work_item_id = m.work_item_id
    WHERE #{pair_filter}
    GROUP BY m.repo_id, m.issue
    """

    case raw_query(sql, bindings) do
      {:ok, rows} ->
        Enum.into(rows, %{}, fn [repo, issue, cost] ->
          {{repo, issue}, (cost || 0.0) * 1.0}
        end)

      _ ->
        %{}
    end
  rescue
    _ -> %{}
  end

  defp compute_age_secs(iso_string) when is_binary(iso_string) do
    case DateTime.from_iso8601(iso_string) do
      {:ok, dt, _} -> DateTime.diff(DateTime.utc_now(), dt, :second)
      _ -> 0
    end
  rescue
    _ -> 0
  end

  defp compute_age_secs(_), do: 0

  # Blackbox adaptation: no repo config → no canonical GitHub URL.
  defp github_issue_url(_repo_id, _issue_number), do: nil

  # ---------------------------------------------------------------------
  # raw_query + row helpers
  # ---------------------------------------------------------------------

  @spec raw_query(String.t(), [term()]) :: {:ok, [[term()]]} | {:error, term()}
  def raw_query(sql, bindings) when is_binary(sql) and is_list(bindings) do
    with_conn(fn conn -> query(conn, sql, bindings) end)
  end

  defp placeholders(list), do: list |> Enum.map(fn _ -> "?" end) |> Enum.join(",")

  defp with_conn(fun), do: Blackbox.DB.with_conn(fun)

  defp query(conn, sql, bindings), do: Blackbox.Sqlite.query!(conn, sql, bindings)

  defp row_to_active_job([
         wi,
         repo,
         node_id,
         entered_at,
         artifacts_json,
         last_event_at,
         workspace_path,
         tmux_session_id,
         github_issue_id
       ]) do
    %{
      work_item_id: wi,
      repo_id: repo,
      current_node_id: node_id,
      entered_node_at: entered_at,
      age_secs: age_seconds(entered_at),
      last_activity_secs: age_seconds(last_event_at),
      artifacts: parse_json_map(artifacts_json),
      workspace_path: workspace_path,
      tmux_session_id: tmux_session_id,
      github_issue: parse_int(github_issue_id)
    }
  end

  defp row_to_active_job([wi, repo, node_id, entered_at, artifacts_json | rest]) do
    last_event_at = List.first(rest)

    %{
      work_item_id: wi,
      repo_id: repo,
      current_node_id: node_id,
      entered_node_at: entered_at,
      age_secs: age_seconds(entered_at),
      last_activity_secs: age_seconds(last_event_at),
      artifacts: parse_json_map(artifacts_json),
      workspace_path: nil,
      tmux_session_id: nil,
      github_issue: nil
    }
  end

  defp parse_json_map(nil), do: %{}
  defp parse_json_map(""), do: %{}

  defp parse_json_map(str) when is_binary(str) do
    case Jason.decode(str) do
      {:ok, m} when is_map(m) -> m
      _ -> %{}
    end
  end

  defp parse_json_map(_), do: %{}

  defp age_seconds(nil), do: nil

  defp age_seconds(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> max(0, DateTime.diff(DateTime.utc_now(), dt, :second))
      {:error, _} -> nil
    end
  end

  defp age_seconds(_), do: nil

  defp parse_int(nil), do: nil
  defp parse_int(n) when is_integer(n), do: n

  defp parse_int(s) when is_binary(s) do
    case Integer.parse(s) do
      {n, _} -> n
      _ -> nil
    end
  end

  defp parse_int(_), do: nil

  # ---------------------------------------------------------------------
  # Ledger summary builder
  # ---------------------------------------------------------------------

  defp build_ledger_summary(conn) do
    sql = """
    SELECT node_id, exit_status, cost_usd, input_tokens, output_tokens,
           cache_read_tokens, quality_metrics_json
    FROM node_executions
    WHERE completed_at IS NOT NULL
    """

    rows = query(conn, sql, [])
    pipeline_jobs = length(rows)

    by_node =
      rows
      |> Enum.group_by(&Enum.at(&1, 0))
      |> Enum.map(fn {node_id, node_rows} ->
        count = length(node_rows)
        cost = Enum.reduce(node_rows, 0.0, &(nil_to_zero(Enum.at(&1, 2)) + &2))
        passes = Enum.count(node_rows, &(Enum.at(&1, 1) == "pass"))
        pass_rate = if count > 0, do: passes / count, else: 0.0

        %{node_id: node_id, count: count, total_cost_usd: cost, pass_rate: pass_rate}
      end)
      |> Enum.sort_by(& &1.node_id)

    by_model = build_by_model(conn)
    by_repo = build_by_repo(conn)
    cost_per_merged = compute_cost_per_merged(conn)
    avg_duration_by_node = build_avg_duration_by_node(conn)

    by_node =
      Enum.map(by_node, fn row ->
        Map.put(row, :avg_duration_secs, Map.get(avg_duration_by_node, row.node_id, nil))
      end)

    {totals, daily} = fetch_rtk_totals()

    claude_daily = safe_meter(fn -> Blackbox.Usage.claude_daily() end, [])
    codex_daily = safe_meter(fn -> Blackbox.Usage.codex_daily() end, [])

    tokscale_totals = nil

    rtk_saved_daily =
      case Blackbox.RTK.fetch_rtk_savings() do
        {:ok, %{daily: d}} -> d
        _ -> []
      end

    total_cost = totals.total_cost_usd
    total_input = totals.total_input_tokens
    total_output = totals.total_output_tokens
    total_cache_read = totals.total_cache_read_tokens
    total_cache_create = totals.total_cache_creation_tokens

    total_non_cached = total_input + total_cache_create

    cache_hit_ratio =
      if total_non_cached + total_cache_read > 0 do
        total_cache_read / (total_non_cached + total_cache_read)
      else
        0.0
      end

    cache_savings = totals[:total_savings_usd] || 0.0
    total_tokens = total_input + total_output + total_cache_read + total_cache_create

    effective_rate =
      if total_tokens > 0, do: total_cost / total_tokens * 1_000_000, else: 0.0

    pipeline_cost = Enum.reduce(rows, 0.0, &(nil_to_zero(Enum.at(&1, 2)) + &2))
    avg_cost = if pipeline_jobs > 0, do: pipeline_cost / pipeline_jobs, else: 0.0

    %{
      total_executions: pipeline_jobs,
      total_cost_usd: total_cost,
      total_input_tokens: total_input,
      total_output_tokens: total_output,
      total_cache_read_tokens: total_cache_read,
      total_cache_creation_tokens: total_cache_create,
      avg_cost_per_job: avg_cost,
      cache_hit_ratio: cache_hit_ratio,
      cache_savings_usd: cache_savings,
      effective_rate_per_m: effective_rate,
      cost_per_merged_pr: cost_per_merged,
      by_node: by_node,
      by_model: by_model,
      by_repo: by_repo,
      daily_spend: daily,
      rtk_state: Blackbox.RTK.rtk_state(),
      claude_daily: claude_daily,
      codex_daily: codex_daily,
      tokscale_totals: tokscale_totals,
      rtk_saved_daily: rtk_saved_daily,
      ccusage_daily_state: :available,
      tokscale_state: :unknown,
      rtk_savings_state: Blackbox.RTK.rtk_savings_state(),
      autonomy: compute_autonomy_rate(conn)
    }
  end

  defp safe_meter(fun, default) do
    fun.()
  rescue
    _ -> default
  catch
    _, _ -> default
  end

  defp fetch_rtk_totals do
    case Blackbox.RTK.fetch_rtk_economics() do
      {:ok, %{daily: days, totals: totals}} ->
        daily =
          Enum.map(days, fn d ->
            %{
              date: d.date,
              spend_usd: d.cost_usd,
              savings_usd: d.savings_usd,
              total_tokens: Map.get(d, :total_tokens, 0),
              cache_read_tokens: Map.get(d, :cache_read_tokens, 0),
              saved_tokens: Map.get(d, :saved_tokens, 0)
            }
          end)

        {totals, daily}

      :error ->
        empty = %{
          total_cost_usd: 0.0,
          total_savings_usd: 0.0,
          total_input_tokens: 0,
          total_output_tokens: 0,
          total_cache_read_tokens: 0,
          total_cache_creation_tokens: 0,
          days: 0
        }

        {empty, []}
    end
  end

  defp build_by_model(conn) do
    sql = """
    SELECT model,
           COUNT(*) as sessions,
           COALESCE(SUM(cost_usd), 0) as total_cost,
           COALESCE(SUM(input_tokens), 0) as input_tokens,
           COALESCE(SUM(output_tokens), 0) as output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens
    FROM node_executions
    WHERE model IS NOT NULL AND cost_usd > 0
    GROUP BY model
    ORDER BY total_cost DESC
    """

    query(conn, sql, [])
    |> Enum.map(fn [model, sessions, cost, input, output, cache] ->
      %{
        model: model,
        sessions: sessions,
        total_cost_usd: cost || 0.0,
        input_tokens: input || 0,
        output_tokens: output || 0,
        cache_read_tokens: cache || 0
      }
    end)
  end

  defp build_by_repo(conn) do
    sql = """
    SELECT s.repo_id,
           COUNT(*) as sessions,
           COALESCE(SUM(n.cost_usd), 0) as total_cost
    FROM node_executions n
    JOIN work_item_status s ON n.work_item_id = s.work_item_id
    WHERE n.cost_usd > 0
    GROUP BY s.repo_id
    ORDER BY total_cost DESC
    """

    query(conn, sql, [])
    |> Enum.map(fn [repo, sessions, cost] ->
      %{repo_id: repo, sessions: sessions, total_cost_usd: cost || 0.0}
    end)
  end

  defp compute_cost_per_merged(conn) do
    sql = """
    SELECT COALESCE(SUM(n.cost_usd), 0),
           COUNT(DISTINCT n.work_item_id)
    FROM node_executions n
    JOIN work_item_status s ON n.work_item_id = s.work_item_id
    WHERE s.current_node_id = 'merged' AND n.cost_usd > 0
    """

    case query(conn, sql, []) do
      [[cost, count]] when is_number(count) and count > 0 -> (cost || 0.0) / count
      _ -> 0.0
    end
  end

  defp compute_autonomy_rate(conn) do
    merged_sql = """
    SELECT work_item_id FROM work_item_status
    WHERE current_node_id = 'merged'
    """

    merged_wis = query(conn, merged_sql, []) |> Enum.map(fn [wi] -> wi end)
    total_merged = length(merged_wis)

    if total_merged == 0 do
      %{autonomous: 0, total: 0, rate: 0.0}
    else
      manual_count =
        Enum.count(merged_wis, fn wi ->
          sql = """
          SELECT COUNT(*) FROM work_item_events
          WHERE work_item_id = ?
            AND payload_json LIKE '%"source"%'
            AND (
              payload_json LIKE '%manual%'
              OR payload_json LIKE '%human%'
              OR payload_json LIKE '%director%'
              OR payload_json LIKE '%ghost_recovery%'
            )
          """

          case query(conn, sql, [wi]) do
            [[count]] when is_integer(count) and count > 0 -> true
            _ -> false
          end
        end)

      autonomous = total_merged - manual_count
      rate = if total_merged > 0, do: autonomous / total_merged, else: 0.0

      %{autonomous: autonomous, total: total_merged, rate: rate}
    end
  end

  defp build_avg_duration_by_node(conn) do
    sql = """
    SELECT node_id,
           AVG(CAST((julianday(completed_at) - julianday(started_at)) * 86400 AS INTEGER))
    FROM node_executions
    WHERE completed_at IS NOT NULL AND started_at IS NOT NULL
    GROUP BY node_id
    """

    query(conn, sql, [])
    |> Enum.reduce(%{}, fn [node_id, avg_secs], acc ->
      Map.put(acc, node_id, if(avg_secs, do: round(avg_secs), else: nil))
    end)
  end

  defp empty_ledger_summary do
    %{
      total_executions: 0,
      total_cost_usd: 0.0,
      total_input_tokens: 0,
      total_output_tokens: 0,
      total_cache_read_tokens: 0,
      avg_cost_per_job: 0.0,
      cache_hit_ratio: 0.0,
      cache_savings_usd: 0.0,
      effective_rate_per_m: 0.0,
      cost_per_merged_pr: 0.0,
      by_node: [],
      by_model: [],
      by_repo: [],
      daily_spend: [],
      rtk_state: :unknown,
      autonomy: %{autonomous: 0, total: 0, rate: 0.0}
    }
  end

  # ---------------------------------------------------------------------
  # Vitals summary builder
  # ---------------------------------------------------------------------

  defp build_vitals_summary(conn) do
    sql = """
    SELECT node_id, exit_status, quality_metrics_json
    FROM node_executions
    WHERE completed_at IS NOT NULL
    """

    rows = query(conn, sql, [])
    total = length(rows)

    exit_statuses =
      rows
      |> Enum.map(&Enum.at(&1, 1))
      |> Enum.reject(&is_nil/1)
      |> Enum.frequencies()

    transcript_metrics =
      rows
      |> Enum.map(&Enum.at(&1, 2))
      |> Enum.map(&parse_transcript_from_qm_json/1)
      |> Enum.reject(&is_nil/1)

    {sum_loops_1k, sum_simplest_1k, sum_admitted_1k, sum_ewpr_pct, sum_loops, sum_simplest,
     sum_ewpr, n} =
      Enum.reduce(transcript_metrics, {0.0, 0.0, 0.0, 0.0, 0, 0, 0, 0}, fn m,
                                                                           {sl1k, ss1k, sa1k, ep,
                                                                            sl, ss, se, n} ->
        {
          sl1k + (get_in(m, ["behavior", "reasoningLoopsPer1k"]) || 0.0),
          ss1k + (get_in(m, ["behavior", "simplestPer1k"]) || 0.0),
          sa1k + (get_in(m, ["behavior", "selfAdmittedPer1k"]) || 0.0),
          ep + (get_in(m, ["ratios", "editsWithoutReadPct"]) || 0.0),
          sl + (get_in(m, ["behavior", "reasoningLoops"]) || 0),
          ss + (get_in(m, ["behavior", "simplestWord"]) || 0),
          se + (get_in(m, ["ratios", "editsWithoutPriorRead"]) || 0),
          n + 1
        }
      end)

    avg = fn sum -> if n > 0, do: sum / n, else: 0.0 end

    failure_rates =
      rows
      |> Enum.group_by(&Enum.at(&1, 0))
      |> Enum.map(fn {node_id, node_rows} ->
        count = length(node_rows)
        fails = Enum.count(node_rows, &(Enum.at(&1, 1) in ["hold", "escalated"]))
        %{node_id: node_id, fail_pct: if(count > 0, do: fails / count, else: 0.0)}
      end)
      |> Enum.sort_by(& &1.node_id)

    {sum_read_edit, sum_research_mut, sum_write_pct, tool_n} =
      Enum.reduce(transcript_metrics, {0.0, 0.0, 0.0, 0}, fn m, {re, rm, wp, tn} ->
        {
          re + (get_in(m, ["ratios", "readEdit"]) || 0.0),
          rm + (get_in(m, ["ratios", "researchMutation"]) || 0.0),
          wp + (get_in(m, ["ratios", "writePctMutation"]) || 0.0),
          tn + 1
        }
      end)

    tavg = fn sum -> if tool_n > 0, do: sum / tool_n, else: 0.0 end

    {sum_avg_ctx, sum_max_ctx, sum_cache_hit, ctx_n} =
      Enum.reduce(transcript_metrics, {0.0, 0, 0.0, 0}, fn m, {ac, mc, ch, cn} ->
        {
          ac + (get_in(m, ["context", "avgContextTokens"]) || 0.0),
          max(mc, get_in(m, ["context", "maxContextTokens"]) || 0),
          ch + (get_in(m, ["context", "cacheHitRatio"]) || 0.0),
          cn + 1
        }
      end)

    cavg = fn sum -> if ctx_n > 0, do: sum / ctx_n, else: 0.0 end

    %{
      total_executions: total,
      exit_statuses: exit_statuses,
      avg_reasoning_loops: avg.(sum_loops),
      avg_simplest_word: avg.(sum_simplest),
      avg_edits_without_prior_read: avg.(sum_ewpr),
      avg_reasoning_loops_per_1k: avg.(sum_loops_1k),
      avg_simplest_per_1k: avg.(sum_simplest_1k),
      avg_self_admitted_per_1k: avg.(sum_admitted_1k),
      avg_edits_without_read_pct: avg.(sum_ewpr_pct),
      failure_rates: failure_rates,
      avg_read_edit: tavg.(sum_read_edit),
      avg_research_mutation: tavg.(sum_research_mut),
      avg_write_pct_mutation: tavg.(sum_write_pct),
      avg_context_tokens: round(cavg.(sum_avg_ctx)),
      max_context_tokens: sum_max_ctx,
      avg_cache_hit_ratio: cavg.(sum_cache_hit),
      avg_median_thinking_depth:
        round(
          tavg.(
            Enum.reduce(transcript_metrics, 0.0, fn m, acc ->
              acc + (get_in(m, ["medianThinkingDepth"]) || 0.0)
            end)
          )
        ),
      avg_thinking_turn_ratio:
        tavg.(
          Enum.reduce(transcript_metrics, 0.0, fn m, acc ->
            acc + (get_in(m, ["thinkingTurnRatio"]) || 0.0)
          end)
        ),
      avg_sentiment_ratio:
        tavg.(
          Enum.reduce(transcript_metrics, 0.0, fn m, acc ->
            acc + (get_in(m, ["sentimentRatio"]) || 0.0)
          end)
        )
    }
  end

  defp empty_vitals_summary do
    %{
      total_executions: 0,
      exit_statuses: %{},
      avg_reasoning_loops: 0.0,
      avg_simplest_word: 0.0,
      avg_edits_without_prior_read: 0.0,
      avg_reasoning_loops_per_1k: 0.0,
      avg_simplest_per_1k: 0.0,
      avg_self_admitted_per_1k: 0.0,
      avg_edits_without_read_pct: 0.0,
      failure_rates: [],
      avg_read_edit: 0.0,
      avg_research_mutation: 0.0,
      avg_write_pct_mutation: 0.0,
      avg_context_tokens: 0,
      max_context_tokens: 0,
      avg_cache_hit_ratio: 0.0,
      avg_median_thinking_depth: 0,
      avg_thinking_turn_ratio: 0.0,
      avg_sentiment_ratio: 0.0
    }
  end

  defp parse_transcript_from_qm_json(nil), do: nil
  defp parse_transcript_from_qm_json(""), do: nil

  defp parse_transcript_from_qm_json(json) when is_binary(json) do
    case Jason.decode(json) do
      {:ok, %{"transcript" => t}} when is_map(t) -> t
      _ -> nil
    end
  end

  defp parse_transcript_from_qm_json(_), do: nil

  defp nil_to_zero(nil), do: 0
  defp nil_to_zero(n), do: n

  # ---------------------------------------------------------------------
  # Vendor + model breakdown
  # ---------------------------------------------------------------------

  @spec vendor_for(String.t() | nil) :: :claude | :codex | :unknown
  def vendor_for(nil), do: :unknown

  def vendor_for(model) when is_binary(model) do
    cond do
      Enum.any?(@claude_model_prefixes, &String.starts_with?(model, &1)) -> :claude
      Enum.any?(@codex_model_prefixes, &String.starts_with?(model, &1)) -> :codex
      true -> :unknown
    end
  end

  def vendor_for(_), do: :unknown

  @spec model_breakdown(pos_integer()) :: [map()]
  def model_breakdown(window_days \\ 14) do
    cutoff = window_cutoff(window_days)

    sql = """
    WITH per_session AS (
      SELECT work_item_id,
             node_id,
             json_extract(payload_json, '$.model') AS model,
             MAX(CAST(json_extract(payload_json, '$.cost_usd') AS REAL)) AS cost_usd,
             MAX(CAST(json_extract(payload_json, '$.input_tokens') AS INTEGER)) AS input_tokens,
             MAX(CAST(json_extract(payload_json, '$.output_tokens') AS INTEGER)) AS output_tokens,
             MAX(CAST(json_extract(payload_json, '$.cache_read_tokens') AS INTEGER)) AS cache_read_tokens
      FROM work_item_events
      WHERE event_type = 'cost_synced'
        AND created_at >= ?
        AND json_extract(payload_json, '$.model') IS NOT NULL
      GROUP BY work_item_id, node_id, model
    ),
    all_node AS (
      SELECT model,
             COUNT(*) AS sessions,
             ROUND(COALESCE(SUM(cost_usd), 0), 4) AS total_cost_usd,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens
      FROM per_session
      GROUP BY model
    ),
    last_impl AS (
      SELECT cs.work_item_id,
             json_extract(cs.payload_json, '$.model') AS model
      FROM work_item_events cs
      JOIN (
        SELECT work_item_id, MAX(id) AS max_id
        FROM work_item_events
        WHERE event_type = 'cost_synced'
          AND node_id = 'implementing'
          AND created_at >= ?
        GROUP BY work_item_id
      ) mx ON mx.work_item_id = cs.work_item_id AND mx.max_id = cs.id
      WHERE json_extract(cs.payload_json, '$.model') IS NOT NULL
    ),
    impl_cost AS (
      SELECT work_item_id,
             json_extract(payload_json, '$.model') AS model,
             MAX(CAST(json_extract(payload_json, '$.cost_usd') AS REAL)) AS cost_usd
      FROM work_item_events
      WHERE event_type = 'cost_synced'
        AND node_id = 'implementing'
        AND created_at >= ?
        AND json_extract(payload_json, '$.model') IS NOT NULL
      GROUP BY work_item_id, model
    ),
    merges AS (
      SELECT DISTINCT work_item_id
      FROM work_item_events
      WHERE event_type = 'terminal_reached'
        AND created_at >= ?
        AND #{@merged_terminal_predicate}
    ),
    impl_agg AS (
      SELECT li.model,
             COUNT(DISTINCT li.work_item_id) AS impl_wis,
             COUNT(DISTINCT CASE WHEN m.work_item_id IS NOT NULL THEN li.work_item_id END) AS impl_merges,
             ROUND(COALESCE(SUM(ic.cost_usd), 0), 4) AS impl_cost_usd
      FROM last_impl li
      LEFT JOIN merges m ON m.work_item_id = li.work_item_id
      LEFT JOIN impl_cost ic ON ic.work_item_id = li.work_item_id AND ic.model = li.model
      GROUP BY li.model
    )
    SELECT an.model,
           an.sessions,
           an.total_cost_usd,
           an.input_tokens,
           an.output_tokens,
           an.cache_read_tokens,
           COALESCE(ia.impl_wis, 0) AS impl_wis,
           COALESCE(ia.impl_merges, 0) AS impl_merges,
           COALESCE(ia.impl_cost_usd, 0) AS impl_cost_usd
    FROM all_node an
    LEFT JOIN impl_agg ia ON ia.model = an.model
    ORDER BY an.total_cost_usd DESC
    """

    params = List.duplicate(cutoff, 4)

    case raw_query(sql, params) do
      {:ok, rows} ->
        Enum.map(rows, fn [
                            model,
                            sessions,
                            cost,
                            input,
                            output,
                            cache_read,
                            impl_wis,
                            impl_merges,
                            impl_cost_usd
                          ] ->
          merge_rate = if impl_wis > 0, do: Float.round(impl_merges / impl_wis, 4), else: 0.0

          cost_per_merge =
            if impl_merges > 0, do: Float.round(impl_cost_usd / impl_merges, 2), else: nil

          %{
            model: model,
            vendor: vendor_for(model),
            sessions: sessions,
            total_cost_usd: cost,
            input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cache_read,
            impl_wis: impl_wis,
            merges: impl_merges,
            impl_cost_usd: impl_cost_usd,
            merge_rate: merge_rate,
            cost_per_merge: cost_per_merge
          }
        end)

      _ ->
        []
    end
  end

  @spec vendor_coverage(pos_integer()) :: [map()]
  def vendor_coverage(window_days \\ 14) do
    cutoff = window_cutoff(window_days)
    started = started_sessions_by_vendor(cutoff)
    tracked = tracked_sessions_by_vendor(cutoff)

    for vendor <- [:claude, :codex] do
      s = Map.get(started, vendor, 0)
      t = Map.get(tracked, vendor, 0)

      %{
        vendor: vendor,
        started_sessions: s,
        tracked_sessions: t,
        coverage: if(s > 0, do: Float.round(t / s, 3), else: 0.0)
      }
    end
  end

  defp started_sessions_by_vendor(cutoff) do
    sql = """
    SELECT
      CASE
        WHEN json_extract(payload_json, '$.agent') LIKE '%codex%' THEN 'codex'
        WHEN json_extract(payload_json, '$.agent') LIKE '%claude%' THEN 'claude'
        ELSE 'unknown'
      END AS vendor,
      COUNT(DISTINCT work_item_id || '|' || node_id) AS sessions
    FROM work_item_events
    WHERE event_type = 'session_started'
      AND created_at >= ?
    GROUP BY vendor
    """

    case raw_query(sql, [cutoff]) do
      {:ok, rows} -> Map.new(rows, fn [vendor, n] -> {vendor_atom(vendor), n} end)
      _ -> %{}
    end
  end

  defp tracked_sessions_by_vendor(cutoff) do
    sql = """
    SELECT work_item_id, node_id, json_extract(payload_json, '$.model') AS model
    FROM work_item_events
    WHERE event_type = 'cost_synced'
      AND created_at >= ?
      AND json_extract(payload_json, '$.model') IS NOT NULL
    GROUP BY work_item_id, node_id, model
    """

    case raw_query(sql, [cutoff]) do
      {:ok, rows} ->
        rows
        |> Enum.group_by(fn [_wi, _node, model] -> vendor_for(model) end)
        |> Map.new(fn {vendor, vrows} ->
          distinct = vrows |> Enum.map(fn [wi, node, _m] -> {wi, node} end) |> Enum.uniq()
          {vendor, length(distinct)}
        end)

      _ ->
        %{}
    end
  end

  defp vendor_atom("claude"), do: :claude
  defp vendor_atom("codex"), do: :codex
  defp vendor_atom(_), do: :unknown

  # ---------------------------------------------------------------------
  # Complexity matrix + tokens/cost per SP
  # ---------------------------------------------------------------------

  @doc "Minimum per-cell n for a complexity-matrix rate to be flagged reliable."
  @spec matrix_min_reliable_n() :: pos_integer()
  def matrix_min_reliable_n, do: @matrix_min_reliable_n

  @doc "R30 PR1 routing anchor."
  @spec tier_routing_anchor() :: String.t()
  def tier_routing_anchor, do: @tier_routing_anchor

  @spec model_complexity_matrix(keyword() | pos_integer()) :: map()
  def model_complexity_matrix(window_days_or_opts \\ [])

  def model_complexity_matrix(window_days) when is_integer(window_days) do
    model_complexity_matrix(window_days: window_days)
  end

  def model_complexity_matrix(opts) when is_list(opts) do
    buckets = ~w(trivial small medium large unknown)
    window_days = Keyword.get(opts, :window_days, 14)

    requested_since = Keyword.get(opts, :since_iso) || window_cutoff(window_days)

    since_iso =
      case Keyword.get(opts, :since_iso) do
        nil -> Enum.max([requested_since, @tier_routing_anchor])
        explicit -> explicit
      end

    until_iso = Keyword.get(opts, :until_iso)

    rows = strict_matrix_rows(since_iso, until_iso, buckets)

    %{rows: rows, since_iso: since_iso, until_iso: until_iso}
  end

  @spec quality_by_model(pos_integer() | keyword()) :: [map()]
  def quality_by_model(window_days) when is_integer(window_days) do
    quality_by_model(window_days: window_days)
  end

  def quality_by_model(opts) when is_list(opts) do
    window_days = Keyword.get(opts, :window_days, 14)
    since_iso = Keyword.get(opts, :since_iso) || window_cutoff(window_days)

    sql = """
    WITH last_impl AS (
      SELECT cs.work_item_id, json_extract(cs.payload_json, '$.model') AS model
      FROM work_item_events cs
      JOIN (
        SELECT work_item_id, MAX(id) AS max_id
        FROM work_item_events
        WHERE event_type = 'cost_synced'
          AND node_id = 'implementing'
          AND created_at >= ?
        GROUP BY work_item_id
      ) mx ON mx.work_item_id = cs.work_item_id AND mx.max_id = cs.id
      WHERE json_extract(cs.payload_json, '$.model') IS NOT NULL
    ),
    review AS (
      SELECT work_item_id,
             SUM(CASE WHEN event_type = 'exit_contract_pass' THEN 1 ELSE 0 END) AS rpass,
             SUM(CASE WHEN event_type = 'exit_contract_fail' THEN 1 ELSE 0 END) AS rfail
      FROM work_item_events
      WHERE node_id = 'local_review'
        AND event_type IN ('exit_contract_pass', 'exit_contract_fail')
        AND created_at >= ?
      GROUP BY work_item_id
    ),
    ci AS (
      SELECT work_item_id,
             SUM(CASE WHEN event_type = 'ci_passed' THEN 1 ELSE 0 END) AS cpass,
             SUM(CASE WHEN event_type = 'ci_failed' THEN 1 ELSE 0 END) AS cfail
      FROM work_item_events
      WHERE event_type IN ('ci_passed', 'ci_failed')
        AND created_at >= ?
      GROUP BY work_item_id
    )
    SELECT li.model,
           COALESCE(SUM(r.rpass), 0) AS rpass,
           COALESCE(SUM(r.rfail), 0) AS rfail,
           COALESCE(SUM(c.cpass), 0) AS cpass,
           COALESCE(SUM(c.cfail), 0) AS cfail
    FROM last_impl li
    LEFT JOIN review r ON r.work_item_id = li.work_item_id
    LEFT JOIN ci c ON c.work_item_id = li.work_item_id
    GROUP BY li.model
    """

    case raw_query(sql, [since_iso, since_iso, since_iso]) do
      {:ok, rows} ->
        rows
        |> Enum.filter(fn [model | _] -> is_binary(model) end)
        |> Enum.map(fn [model, rpass, rfail, cpass, cfail] ->
          %{
            model: model,
            vendor: vendor_for(model),
            review_pass: rpass,
            review_fail: rfail,
            review_pass_rate: rate(rpass, rpass + rfail),
            ci_pass: cpass,
            ci_fail: cfail,
            ci_pass_rate: rate(cpass, cpass + cfail)
          }
        end)

      _ ->
        []
    end
  end

  defp rate(_num, 0), do: nil
  defp rate(num, total), do: Float.round(num / total, 4)

  @spec tokens_per_sp_by_complexity(keyword()) :: map()
  def tokens_per_sp_by_complexity(opts \\ []) when is_list(opts) do
    buckets = ~w(trivial small medium large unknown)
    window_days = Keyword.get(opts, :window_days, 14)
    since_iso = Keyword.get(opts, :since_iso) || window_cutoff(window_days)
    until_iso = Keyword.get(opts, :until_iso)

    rows = tokens_per_sp_rows(since_iso, buckets)
    %{rows: rows, since_iso: since_iso, until_iso: until_iso}
  end

  @spec cost_per_sp_by_complexity(keyword()) :: map()
  def cost_per_sp_by_complexity(opts \\ []) when is_list(opts) do
    buckets = ~w(trivial small medium large unknown)
    window_days = Keyword.get(opts, :window_days, 14)
    since_iso = Keyword.get(opts, :since_iso) || window_cutoff(window_days)
    until_iso = Keyword.get(opts, :until_iso)

    rows = cost_per_sp_rows(since_iso, buckets)
    %{rows: rows, since_iso: since_iso, until_iso: until_iso}
  end

  defp tokens_per_sp_rows(since_iso, buckets) do
    sql = """
    WITH merged AS (
      SELECT DISTINCT work_item_id
      FROM work_item_events
      WHERE event_type = 'terminal_reached'
        AND #{@merged_terminal_predicate}
        AND created_at >= ?
    ),
    last_impl AS (
      SELECT cs.work_item_id, json_extract(cs.payload_json, '$.model') AS model
      FROM work_item_events cs
      JOIN (
        SELECT work_item_id, MAX(id) AS max_id
        FROM work_item_events
        WHERE event_type = 'cost_synced'
          AND node_id = 'implementing'
          AND created_at >= ?
        GROUP BY work_item_id
      ) mx ON mx.work_item_id = cs.work_item_id AND mx.max_id = cs.id
      WHERE json_extract(cs.payload_json, '$.model') IS NOT NULL
    ),
    size_bucket AS (
      SELECT DISTINCT e.work_item_id,
        #{@size_bucket_case} AS bucket
      FROM work_item_events e
      WHERE e.event_type = 'node_entered'
        AND e.node_id = 'intake'
        AND e.created_at >= ?
    ),
    impl_dedup AS (
      SELECT work_item_id, node_id,
             json_extract(payload_json, '$.model') AS model,
             MAX(CAST(json_extract(payload_json, '$.input_tokens') AS INTEGER)) AS input_tokens,
             MAX(CAST(json_extract(payload_json, '$.output_tokens') AS INTEGER)) AS output_tokens
      FROM work_item_events
      WHERE event_type = 'cost_synced'
        AND node_id = 'implementing'
        AND json_extract(payload_json, '$.model') IS NOT NULL
        AND work_item_id IN (SELECT work_item_id FROM merged)
      GROUP BY work_item_id, node_id, model
    ),
    impl_tokens AS (
      SELECT work_item_id,
             COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0) AS tokens
      FROM impl_dedup
      GROUP BY work_item_id
    ),
    body AS (
      SELECT e1.work_item_id,
             json_extract(e1.payload_json, '$.ctx.issue_body') AS issue_body,
             json_extract(e1.payload_json, '$.ctx.effort') AS effort
      FROM work_item_events e1
      WHERE e1.event_type = 'node_entered'
        AND e1.work_item_id IN (SELECT work_item_id FROM merged)
        AND json_extract(e1.payload_json, '$.ctx.issue_body') IS NOT NULL
        AND e1.id = (
          SELECT MAX(e2.id) FROM work_item_events e2
          WHERE e2.work_item_id = e1.work_item_id
            AND e2.event_type = 'node_entered'
            AND json_extract(e2.payload_json, '$.ctx.issue_body') IS NOT NULL
        )
    )
    SELECT li.model,
           COALESCE(sb.bucket, 'unknown') AS bucket,
           COALESCE(it.tokens, 0) AS tokens,
           b.issue_body,
           b.effort
    FROM merged mg
    JOIN last_impl li USING(work_item_id)
    LEFT JOIN size_bucket sb USING(work_item_id)
    LEFT JOIN impl_tokens it USING(work_item_id)
    LEFT JOIN body b USING(work_item_id)
    """

    params = [since_iso, since_iso, since_iso]

    case raw_query(sql, params) do
      {:ok, rows} -> normalize_tokens_per_sp_rows(rows, buckets)
      _ -> []
    end
  end

  defp normalize_tokens_per_sp_rows(rows, buckets) do
    rows
    |> Enum.filter(fn [model | _] -> is_binary(model) end)
    |> Enum.reduce(%{}, fn [model, bucket, tokens, body, effort], acc ->
      sp = Blackbox.StoryPoints.parse_points(body, effort)

      if is_nil(sp) or sp <= 0 do
        acc
      else
        key = {model, bucket}
        {t, s, n} = Map.get(acc, key, {0, 0.0, 0})
        Map.put(acc, key, {t + (tokens || 0), s + sp, n + 1})
      end
    end)
    |> Enum.group_by(fn {{model, _bucket}, _} -> model end)
    |> Enum.map(fn {model, entries} ->
      by_bucket =
        for {{_model, bucket}, {tokens, sp, n}} <- entries, into: %{} do
          tps = if sp > 0, do: Float.round(tokens / sp, 1), else: 0.0
          {bucket, %{tokens: tokens, story_points: Float.round(sp, 1), tokens_per_sp: tps, n: n}}
        end

      filled =
        Enum.reduce(buckets, by_bucket, fn b, m ->
          Map.put_new(m, b, %{tokens: 0, story_points: 0.0, tokens_per_sp: 0.0, n: 0})
        end)

      %{model: model, vendor: vendor_for(model), by_bucket: filled}
    end)
    |> Enum.sort_by(
      fn r -> r.by_bucket |> Map.values() |> Enum.map(& &1.n) |> Enum.sum() end,
      :desc
    )
  end

  defp cost_per_sp_rows(since_iso, buckets) do
    sql = """
    WITH merged AS (
      SELECT DISTINCT work_item_id
      FROM work_item_events
      WHERE event_type = 'terminal_reached'
        AND #{@merged_terminal_predicate}
        AND created_at >= ?
    ),
    last_impl AS (
      SELECT cs.work_item_id, json_extract(cs.payload_json, '$.model') AS model
      FROM work_item_events cs
      JOIN (
        SELECT work_item_id, MAX(id) AS max_id
        FROM work_item_events
        WHERE event_type = 'cost_synced'
          AND node_id = 'implementing'
          AND created_at >= ?
        GROUP BY work_item_id
      ) mx ON mx.work_item_id = cs.work_item_id AND mx.max_id = cs.id
      WHERE json_extract(cs.payload_json, '$.model') IS NOT NULL
    ),
    size_bucket AS (
      SELECT DISTINCT e.work_item_id,
        #{@size_bucket_case} AS bucket
      FROM work_item_events e
      WHERE e.event_type = 'node_entered'
        AND e.node_id = 'intake'
        AND e.created_at >= ?
    ),
    impl_dedup AS (
      SELECT work_item_id, node_id,
             json_extract(payload_json, '$.model') AS model,
             MAX(CAST(json_extract(payload_json, '$.cost_usd') AS REAL)) AS cost_usd
      FROM work_item_events
      WHERE event_type = 'cost_synced'
        AND node_id = 'implementing'
        AND json_extract(payload_json, '$.model') IS NOT NULL
        AND work_item_id IN (SELECT work_item_id FROM merged)
      GROUP BY work_item_id, node_id, model
    ),
    impl_cost AS (
      SELECT work_item_id,
             COALESCE(SUM(cost_usd), 0.0) AS cost
      FROM impl_dedup
      GROUP BY work_item_id
    ),
    body AS (
      SELECT e1.work_item_id,
             json_extract(e1.payload_json, '$.ctx.issue_body') AS issue_body,
             json_extract(e1.payload_json, '$.ctx.effort') AS effort
      FROM work_item_events e1
      WHERE e1.event_type = 'node_entered'
        AND e1.work_item_id IN (SELECT work_item_id FROM merged)
        AND json_extract(e1.payload_json, '$.ctx.issue_body') IS NOT NULL
        AND e1.id = (
          SELECT MAX(e2.id) FROM work_item_events e2
          WHERE e2.work_item_id = e1.work_item_id
            AND e2.event_type = 'node_entered'
            AND json_extract(e2.payload_json, '$.ctx.issue_body') IS NOT NULL
        )
    )
    SELECT li.model,
           COALESCE(sb.bucket, 'unknown') AS bucket,
           COALESCE(ic.cost, 0) AS cost,
           b.issue_body,
           b.effort
    FROM merged mg
    JOIN last_impl li USING(work_item_id)
    LEFT JOIN size_bucket sb USING(work_item_id)
    LEFT JOIN impl_cost ic USING(work_item_id)
    LEFT JOIN body b USING(work_item_id)
    """

    params = [since_iso, since_iso, since_iso]

    case raw_query(sql, params) do
      {:ok, rows} -> normalize_cost_per_sp_rows(rows, buckets)
      _ -> []
    end
  end

  defp normalize_cost_per_sp_rows(rows, buckets) do
    rows
    |> Enum.filter(fn [model | _] -> is_binary(model) end)
    |> Enum.reduce(%{}, fn [model, bucket, cost, body, effort], acc ->
      sp = Blackbox.StoryPoints.parse_points(body, effort)

      if is_nil(sp) or sp <= 0 do
        acc
      else
        key = {model, bucket}
        {c, s, n} = Map.get(acc, key, {0.0, 0.0, 0})
        Map.put(acc, key, {c + (cost || 0) * 1.0, s + sp, n + 1})
      end
    end)
    |> Enum.group_by(fn {{model, _bucket}, _} -> model end)
    |> Enum.map(fn {model, entries} ->
      by_bucket =
        for {{_model, bucket}, {cost, sp, n}} <- entries, into: %{} do
          cps = if sp > 0, do: Float.round(cost / sp, 2), else: 0.0

          {bucket,
           %{cost: Float.round(cost, 2), story_points: Float.round(sp, 1), cost_per_sp: cps, n: n}}
        end

      filled =
        Enum.reduce(buckets, by_bucket, fn b, m ->
          Map.put_new(m, b, %{cost: 0.0, story_points: 0.0, cost_per_sp: 0.0, n: 0})
        end)

      %{model: model, vendor: vendor_for(model), by_bucket: filled}
    end)
    |> Enum.sort_by(
      fn r -> r.by_bucket |> Map.values() |> Enum.map(& &1.n) |> Enum.sum() end,
      :desc
    )
  end

  defp strict_matrix_rows(since_iso, until_iso, buckets) do
    {term_upper_clause, term_upper_params} =
      case until_iso do
        nil -> {"", []}
        iso when is_binary(iso) -> {" AND created_at < ?", [iso]}
      end

    {wk_upper_clause, wk_upper_params} =
      case until_iso do
        nil -> {"", []}
        iso when is_binary(iso) -> {" AND k.created_at < ?", [iso]}
      end

    sql = """
    WITH last_impl AS (
      SELECT cs.work_item_id,
             json_extract(cs.payload_json, '$.model') AS model
      FROM work_item_events cs
      JOIN (
        SELECT work_item_id, MAX(id) AS max_id
        FROM work_item_events
        WHERE event_type = 'cost_synced'
          AND node_id = 'implementing'
          AND created_at >= ?#{term_upper_clause}
        GROUP BY work_item_id
      ) mx ON mx.work_item_id = cs.work_item_id AND mx.max_id = cs.id
      WHERE json_extract(cs.payload_json, '$.model') IS NOT NULL
    ),
    size_bucket AS (
      SELECT DISTINCT e.work_item_id,
        #{@size_bucket_case} AS bucket
      FROM work_item_events e
      WHERE e.event_type = 'node_entered'
        AND e.node_id = 'intake'
        AND e.created_at >= ?#{term_upper_clause}
    ),
    merges AS (
      SELECT DISTINCT work_item_id
      FROM work_item_events
      WHERE event_type = 'terminal_reached'
        AND #{@merged_terminal_predicate}
        AND created_at >= ?#{term_upper_clause}
    ),
    excluded AS (
      SELECT DISTINCT work_item_id
      FROM work_item_events
      WHERE event_type = 'terminal_reached'
        AND created_at >= ?#{term_upper_clause}
        AND NOT #{@merged_terminal_predicate}
        AND (
          json_extract(payload_json, '$.outcome') IN (
            'cluster_blocked', 'issue_exhausted', 'cluster_succeeded',
            'escalation_exhausted', 'captain_stuck', 'captain_escalated',
            'captain_restart_clean', 'captain_mistriaged', 'api_shutdown'
          )
          OR json_extract(payload_json, '$.final_node') = 'human_required'
          OR json_extract(payload_json, '$.condition') = 'human_required'
          OR (json_extract(payload_json, '$.final_node') = 'intake'
              AND json_extract(payload_json, '$.condition') IN ('bounced', 'intake_bounced'))
        )
      UNION
      SELECT DISTINCT k.work_item_id
      FROM work_item_events k
      WHERE k.event_type = 'watch_kill'
        AND k.created_at >= ?#{wk_upper_clause}
        AND k.work_item_id NOT IN (SELECT work_item_id FROM merges)
      UNION
      SELECT work_item_id FROM work_item_visibility WHERE kind != 'pipeline'
    )
    SELECT li.model, sb.bucket,
           COUNT(*) AS n,
           SUM(CASE WHEN m.work_item_id IS NOT NULL THEN 1 ELSE 0 END) AS merges
    FROM last_impl li
    LEFT JOIN size_bucket sb USING(work_item_id)
    LEFT JOIN merges m USING(work_item_id)
    LEFT JOIN excluded x USING(work_item_id)
    WHERE x.work_item_id IS NULL
    GROUP BY li.model, sb.bucket
    """

    params =
      [since_iso] ++
        term_upper_params ++
        [since_iso] ++
        term_upper_params ++
        [since_iso] ++
        term_upper_params ++
        [since_iso] ++
        term_upper_params ++
        [since_iso] ++
        wk_upper_params

    case raw_query(sql, params) do
      {:ok, rows} -> normalize_strict_rows(rows, buckets)
      _ -> []
    end
  end

  defp normalize_strict_rows(rows, buckets) do
    rows
    |> Enum.filter(fn [model, _bucket, _n, _m] -> is_binary(model) end)
    |> Enum.group_by(fn [model, _b, _n, _m] -> model end)
    |> Enum.map(fn {model, model_rows} ->
      by_bucket =
        for [_model, bucket, n, merges] <- model_rows,
            bucket != nil,
            into: %{} do
          rate = if n > 0, do: Float.round(merges / n, 4), else: 0.0
          {bucket, %{rate: rate, n: n, mean_cost_usd: 0.0, reliable: n >= @matrix_min_reliable_n}}
        end

      filled =
        Enum.reduce(buckets, by_bucket, fn b, acc ->
          Map.put_new(acc, b, %{rate: 0.0, n: 0, mean_cost_usd: 0.0, reliable: false})
        end)

      %{model: model, vendor: vendor_for(model), by_bucket: filled}
    end)
    |> Enum.sort_by(
      fn r -> r.by_bucket |> Map.values() |> Enum.map(& &1.n) |> Enum.sum() end,
      :desc
    )
  end

  # ---------------------------------------------------------------------
  # Rework + failure classes
  # ---------------------------------------------------------------------

  @spec rework_rate_by_model(pos_integer()) :: [map()]
  def rework_rate_by_model(window_days \\ 14) do
    cutoff = window_cutoff(window_days)

    sql = """
    WITH sessions AS (
      SELECT json_extract(payload_json, '$.model') AS model,
             work_item_id, node_id,
             COUNT(*) AS visits
      FROM work_item_events
      WHERE event_type = 'cost_synced'
        AND created_at >= ?
        AND node_id IN ('implementing','local_review')
        AND json_extract(payload_json, '$.model') IS NOT NULL
      GROUP BY model, work_item_id, node_id
    ),
    force_approves AS (
      SELECT DISTINCT work_item_id
      FROM work_item_events
      WHERE event_type = 'force_approved'
        AND node_id IN ('implementing','local_review')
        AND created_at >= ?
    ),
    review_cycles AS (
      SELECT work_item_id, COUNT(*) AS n
      FROM work_item_events
      WHERE event_type = 'node_entered'
        AND node_id = 'local_review'
        AND created_at >= ?
      GROUP BY work_item_id
      HAVING COUNT(*) >= 3
    )
    SELECT s.model,
           COUNT(*) AS sessions,
           SUM(CASE WHEN fa.work_item_id IS NOT NULL THEN 1 ELSE 0 END) AS force_approves,
           SUM(CASE WHEN rc.work_item_id IS NOT NULL THEN 1 ELSE 0 END) AS cycles_3_plus
    FROM sessions s
    LEFT JOIN force_approves fa ON fa.work_item_id = s.work_item_id
    LEFT JOIN review_cycles rc ON rc.work_item_id = s.work_item_id
    GROUP BY s.model
    ORDER BY sessions DESC
    """

    case raw_query(sql, [cutoff, cutoff, cutoff]) do
      {:ok, rows} ->
        Enum.map(rows, fn [model, sessions, force_approves, cycles_3_plus] ->
          rework = max(force_approves, cycles_3_plus)
          rework_rate = if sessions > 0, do: Float.round(rework / sessions, 4), else: 0.0

          %{
            model: model,
            vendor: vendor_for(model),
            sessions: sessions,
            force_approves: force_approves,
            cycles_3_plus: cycles_3_plus,
            rework_sessions: rework,
            rework_rate: rework_rate
          }
        end)

      _ ->
        []
    end
  end

  @spec fleet_rework_rate(pos_integer()) :: float()
  def fleet_rework_rate(window_days \\ 7) do
    rows = rework_rate_by_model(window_days)
    total_sessions = Enum.sum(Enum.map(rows, & &1.sessions))
    rework = Enum.sum(Enum.map(rows, & &1.rework_sessions))

    if total_sessions > 0, do: Float.round(rework / total_sessions, 4), else: 0.0
  end

  @spec failure_classes(pos_integer()) :: [map()]
  def failure_classes(window_days \\ 14) do
    cutoff = window_cutoff(window_days)

    with_cost = """
    WITH classes AS (
      SELECT COALESCE(json_extract(payload_json, '$.classification'), 'unknown') AS classification,
             work_item_id
      FROM work_item_events
      WHERE event_type = 'coroner_findings' AND created_at >= ?
    )
    SELECT c.classification,
           COUNT(DISTINCT c.work_item_id) AS wis,
           COUNT(*) AS findings,
           ROUND(COALESCE(SUM(u.cost), 0), 2) AS cost
    FROM classes c
    LEFT JOIN (SELECT work_item_id, SUM(cost_usd) AS cost FROM usage_messages GROUP BY work_item_id) u
      ON u.work_item_id = c.work_item_id
    GROUP BY c.classification
    ORDER BY wis DESC, findings DESC
    """

    no_cost = """
    SELECT COALESCE(json_extract(payload_json, '$.classification'), 'unknown') AS classification,
           COUNT(DISTINCT work_item_id) AS wis,
           COUNT(*) AS findings,
           0 AS cost
    FROM work_item_events
    WHERE event_type = 'coroner_findings' AND created_at >= ?
    GROUP BY classification
    ORDER BY wis DESC, findings DESC
    """

    rows =
      case raw_query(with_cost, [cutoff]) do
        {:ok, rows} ->
          rows

        _ ->
          case raw_query(no_cost, [cutoff]) do
            {:ok, rows} -> rows
            _ -> []
          end
      end

    Enum.map(rows, fn [classification, wis, findings, cost] ->
      %{
        classification: classification || "unknown",
        wis: wis || 0,
        findings: findings || 0,
        cost: (cost || 0) / 1
      }
    end)
  end

  # ---------------------------------------------------------------------
  # Vendor daily breakdown + Claude daily
  # ---------------------------------------------------------------------

  @spec vendor_daily_breakdown(pos_integer()) :: [map()]
  def vendor_daily_breakdown(days \\ 14) do
    cutoff = window_cutoff(days)

    sql = """
    WITH per_session AS (
      SELECT date(created_at) AS day,
             work_item_id, node_id,
             json_extract(payload_json, '$.model') AS model,
             MAX(CAST(json_extract(payload_json, '$.cost_usd') AS REAL)) AS cost_usd,
             MAX(COALESCE(CAST(json_extract(payload_json, '$.input_tokens') AS INTEGER), 0) +
                 COALESCE(CAST(json_extract(payload_json, '$.output_tokens') AS INTEGER), 0) +
                 COALESCE(CAST(json_extract(payload_json, '$.cache_read_tokens') AS INTEGER), 0) +
                 COALESCE(CAST(json_extract(payload_json, '$.cache_creation_tokens') AS INTEGER), 0)) AS tokens,
             MAX(COALESCE(CAST(json_extract(payload_json, '$.input_tokens') AS INTEGER), 0) +
                 COALESCE(CAST(json_extract(payload_json, '$.output_tokens') AS INTEGER), 0) +
                 COALESCE(CAST(json_extract(payload_json, '$.cache_creation_tokens') AS INTEGER), 0)) AS work_tokens
      FROM work_item_events
      WHERE event_type = 'cost_synced'
        AND created_at >= ?
        AND json_extract(payload_json, '$.model') IS NOT NULL
      GROUP BY day, work_item_id, node_id, model
    )
    SELECT day, model,
           SUM(tokens) AS tokens,
           SUM(work_tokens) AS work_tokens,
           SUM(cost_usd) AS cost_usd,
           COUNT(*) AS sessions
    FROM per_session
    GROUP BY day, model
    ORDER BY day
    """

    rows =
      case raw_query(sql, [cutoff]) do
        {:ok, r} -> r
        _ -> []
      end

    by_day =
      Enum.reduce(rows, %{}, fn [day, model, tokens, work_tokens, cost, sessions], acc ->
        bucket =
          Map.get(acc, day, %{
            claude_tokens: 0,
            claude_work_tokens: 0,
            claude_cost_usd: 0.0,
            claude_sessions: 0,
            codex_tokens: 0,
            codex_work_tokens: 0,
            codex_cost_usd: 0.0,
            codex_sessions: 0
          })

        case vendor_for(model) do
          :claude ->
            Map.put(acc, day, %{
              bucket
              | claude_tokens: bucket.claude_tokens + (tokens || 0),
                claude_work_tokens: bucket.claude_work_tokens + (work_tokens || 0),
                claude_cost_usd: bucket.claude_cost_usd + (cost || 0.0),
                claude_sessions: bucket.claude_sessions + sessions
            })

          :codex ->
            Map.put(acc, day, %{
              bucket
              | codex_tokens: bucket.codex_tokens + (tokens || 0),
                codex_work_tokens: bucket.codex_work_tokens + (work_tokens || 0),
                codex_cost_usd: bucket.codex_cost_usd + (cost || 0.0),
                codex_sessions: bucket.codex_sessions + sessions
            })

          _ ->
            Map.put(acc, day, bucket)
        end
      end)

    fill_daily_window(by_day, days, %{
      claude_tokens: 0,
      claude_work_tokens: 0,
      claude_cost_usd: 0.0,
      claude_sessions: 0,
      codex_tokens: 0,
      codex_work_tokens: 0,
      codex_cost_usd: 0.0,
      codex_sessions: 0
    })
  end

  @spec claude_daily_tokens(pos_integer()) :: [map()]
  def claude_daily_tokens(days \\ 14) do
    vendor_daily_breakdown(days)
    |> Enum.map(fn d ->
      %{
        date_iso: d.date_iso,
        total_tokens: d.claude_tokens,
        cost_usd: d.claude_cost_usd
      }
    end)
  end

  # ---------------------------------------------------------------------
  # Shared internals
  # ---------------------------------------------------------------------

  defp window_cutoff(days) when is_integer(days) and days > 0 do
    DateTime.utc_now()
    |> DateTime.add(-days * 86_400, :second)
    |> DateTime.to_iso8601()
  end

  defp fill_daily_window(by_day, days, default_value) do
    today = Date.utc_today()

    for n <- (days - 1)..0//-1 do
      date = Date.add(today, -n)
      iso = Date.to_iso8601(date)

      day_data = Map.get(by_day, iso, default_value)
      Map.put(day_data, :date_iso, iso)
    end
  end
end
