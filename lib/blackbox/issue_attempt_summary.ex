defmodule Blackbox.IssueAttemptSummary do
  @moduledoc """
  Per-issue cluster state machine, read-only projection of prior events.

  Ported from `Crew.IssueAttemptSummary` — `state/2` only (the read path the
  Ledger's cluster-state tiles consume). Five states derived on demand from
  `work_item_events`:

    * `:exploring`         — v1-v2. Normal pipeline.
    * `:escalating`        — v3-v4.
    * `:exhausted`         — v5+.
    * `:cluster_blocked`   — last 3 versions dead at the same node, zero commits.
    * `:cluster_succeeded` — a sibling version merged with substance.

  Fail-closed: ANY query failure → `:exploring`.

  NOTE (blackbox adaptation): the upstream `cluster_blocked?` signature is owned
  by `Crew.IssueSelector` (operational, not ported). Here it always returns
  `false` (the documented fail-open default), so a genuinely cluster-blocked
  issue classifies as `:exhausted`/`:escalating` instead. See the port report.
  """

  require Logger

  @type state ::
          :exploring
          | :escalating
          | :exhausted
          | :cluster_blocked
          | :cluster_succeeded

  @exhausted_threshold 5
  @escalating_threshold 3

  @doc """
  Resolve the cluster state for `(github_issue, repo_id)`.

  The 1-arity overload walks every repo (`repo_id = "%"`).
  """
  @spec state(integer(), String.t()) :: state()
  def state(github_issue, repo_id)
      when is_integer(github_issue) and is_binary(repo_id) do
    # NOTE (blackbox adaptation): the `:cluster_blocked` branch is intentionally
    # omitted — its signature is owned by the operational `Crew.IssueSelector`
    # (not ported), so `cluster_blocked_signature?/2` is fail-open `false` here
    # and a genuinely cluster-blocked issue classifies as `:exhausted` /
    # `:escalating` instead. See the port report + `cluster_blocked_signature?/2`.
    cond do
      merged_with_substance?(github_issue, repo_id) -> :cluster_succeeded
      exhausted?(github_issue, repo_id) -> :exhausted
      version_count(github_issue, repo_id) >= @escalating_threshold -> :escalating
      true -> :exploring
    end
  rescue
    e ->
      Logger.warning(
        "IssueAttemptSummary.state crashed for issue=#{inspect(github_issue)} " <>
          "repo=#{inspect(repo_id)}: #{inspect(e)}; defaulting to :exploring"
      )

      :exploring
  catch
    :exit, _ -> :exploring
  end

  @spec state(integer()) :: state()
  def state(github_issue) when is_integer(github_issue) do
    state(github_issue, "%")
  end

  @doc """
  Number of distinct version ladder rungs (`v\\d+` from the work_item_id) we've
  spawned for this issue since the most recent `attempt_counter_reset`.
  """
  @spec version_count(integer(), String.t()) :: non_neg_integer()
  def version_count(github_issue, repo_id)
      when is_integer(github_issue) and is_binary(repo_id) do
    repo_clause = if repo_id == "%", do: "repo_id LIKE ?", else: "repo_id = ?"

    sql = """
    SELECT DISTINCT work_item_id
    FROM work_item_events
    WHERE #{repo_clause}
      AND CAST(json_extract(payload_json, '$.github_issue') AS INTEGER) = ?
      AND id > IFNULL(
        (SELECT MAX(id) FROM work_item_events
         WHERE #{repo_clause}
           AND event_type = 'attempt_counter_reset'
           AND CAST(json_extract(payload_json, '$.github_issue') AS INTEGER) = ?),
        0
      )
    """

    case Blackbox.Queries.raw_query(sql, [repo_id, github_issue, repo_id, github_issue]) do
      {:ok, rows} ->
        rows
        |> Enum.map(fn [wi] -> parse_version_from_wi(wi) end)
        |> Enum.reject(&is_nil/1)
        |> Enum.uniq()
        |> length()

      _ ->
        0
    end
  rescue
    _ -> 0
  catch
    :exit, _ -> 0
  end

  @doc """
  True when any prior version of this issue reached a substance-passing merge.
  """
  @spec merged_with_substance?(integer(), String.t()) :: boolean()
  def merged_with_substance?(github_issue, repo_id)
      when is_integer(github_issue) and is_binary(repo_id) do
    repo_clause = if repo_id == "%", do: "repo_id LIKE ?", else: "repo_id = ?"

    sql = """
    SELECT 1
    FROM work_item_events
    WHERE #{repo_clause}
      AND event_type = 'terminal_reached'
      AND CAST(json_extract(payload_json, '$.github_issue') AS INTEGER) = ?
      AND (
        json_extract(payload_json, '$.outcome') IN ('merged', 'cluster_succeeded')
        OR json_extract(payload_json, '$.condition') IN ('pr_merged', 'pr_merged_by_reaction')
        OR json_extract(payload_json, '$.final_node') IN ('docked', 'merged')
        OR json_extract(payload_json, '$.kind') = 'merged'
      )
    LIMIT 1
    """

    case Blackbox.Queries.raw_query(sql, [repo_id, github_issue]) do
      {:ok, [_ | _]} -> true
      _ -> false
    end
  rescue
    _ -> false
  catch
    :exit, _ -> false
  end

  @doc """
  Blackbox adaptation: the "last 3 versions dead at the same node with zero
  commits" signature is owned by the operational `Crew.IssueSelector` (not
  ported). Fail-open to `false` (the upstream default on query failure).
  """
  @spec cluster_blocked_signature?(integer(), String.t()) :: boolean()
  def cluster_blocked_signature?(github_issue, repo_id)
      when is_integer(github_issue) and is_binary(repo_id) do
    false
  end

  @doc "True when v5+ have been spawned."
  @spec exhausted?(integer(), String.t()) :: boolean()
  def exhausted?(github_issue, repo_id) do
    version_count(github_issue, repo_id) >= @exhausted_threshold
  end

  defp parse_version_from_wi(wi) when is_binary(wi) do
    case Regex.run(~r/v(\d+)/, wi) do
      [_, n] ->
        case Integer.parse(n) do
          {v, _} -> v
          _ -> nil
        end

      _ ->
        nil
    end
  end

  defp parse_version_from_wi(_), do: nil
end
