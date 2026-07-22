defmodule Blackbox.Ingest.Attribution do
  @moduledoc """
  Classify a transcript `cwd` into a fleet lane + source + work reference.

  Ported/adapted from skeleton-crew's `Crew.UsageMeter.Attribution`. Returns
  `%{lane:, source:, work_ref:, project:}`:

    * worktree paths (`~/.skeleton-crew/worktrees/{repo}/{wi}-{node}`) →
      `lane: "pipeline"`, `source: "skeleton-crew"`, `work_ref: wi`,
      `project: repo` — these tokens are attributable to the crew pipeline, so
      they fold into the skeleton-crew fleet source regardless of the transcript
      origin (claude/codex).
    * oversight session dirs (`~/.skeleton-crew/agents`, `.../admiral*`,
      `.../monitor*`) → `lane: "oversight"`, keeping the adapter's native source.
    * everything else → `lane: "interactive"`, adapter source, `project` = the
      cwd basename (the operator's own working dir).
  """

  @type t :: %{
          lane: String.t(),
          source: String.t(),
          work_ref: String.t() | nil,
          project: String.t() | nil
        }

  @spec classify(String.t() | nil, String.t()) :: t()
  def classify(cwd, default_source) when is_binary(cwd) and is_binary(default_source) do
    cond do
      String.contains?(cwd, "/.skeleton-crew/worktrees/") ->
        rest = cwd |> String.split("/.skeleton-crew/worktrees/", parts: 2) |> List.last()

        case String.split(rest, "/", parts: 2) do
          [repo, seg] ->
            {wi, _node} = split_wi_node(seg)
            %{lane: "pipeline", source: "skeleton-crew", work_ref: wi, project: repo}

          _ ->
            %{lane: "pipeline", source: "skeleton-crew", work_ref: nil, project: nil}
        end

      oversight?(cwd) ->
        %{lane: "oversight", source: default_source, work_ref: nil, project: nil}

      true ->
        %{lane: "interactive", source: default_source, work_ref: nil, project: basename(cwd)}
    end
  end

  def classify(_cwd, default_source) when is_binary(default_source) do
    %{lane: "interactive", source: default_source, work_ref: nil, project: nil}
  end

  defp oversight?(cwd) do
    String.contains?(cwd, "/.skeleton-crew/agents") or
      String.contains?(cwd, "/.skeleton-crew/admiral") or
      String.contains?(cwd, "/.skeleton-crew/monitor")
  end

  defp basename(cwd) do
    case Path.basename(cwd) do
      "" -> nil
      b -> b
    end
  end

  # Worktree dir is `{work_item_id}-{node_id}`; WI ids end in `-auto`, so the
  # first `-auto-` boundary splits WI from a node that may contain dashes.
  defp split_wi_node(seg) do
    case String.split(seg, "-auto-", parts: 2) do
      [base, node] -> {base <> "-auto", node}
      [_] -> {seg, nil}
    end
  end
end
