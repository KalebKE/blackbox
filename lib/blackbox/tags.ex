defmodule Blackbox.Tags do
  @moduledoc """
  Resolve the tag set for a usage event / work unit from raw facts.

  Tags replace the old fixed `lane` enum with a user-controlled vocabulary.
  Resolution precedence (highest first):

    1. **explicit session tags** — a `session_tags` registration for the event's
       `(source, session_id)`, dropped in via the `blackbox-tag` hook script or
       the push `POST /api/v1/tags` endpoint. Passed in by the caller (which
       holds the store connection) as the 2nd argument.
    2. **rules file** — `~/.blackbox/rules.yaml` (path in `:blackbox, :rules_path`):
       an ordered list of `{match: {...}, tags: [...]}`. The first rule whose
       match conditions all hold wins. Match keys: `cwd_glob` + `model` (glob),
       `source` + `project` (exact); multiple keys are AND-ed.
    3. **shipped defaults** — the historical `Attribution` lane logic expressed
       as tags: crew worktree cwd → `["skeleton-crew"]`, oversight dirs →
       `["oversight"]`, everything else → `["interactive"]`.

  Raw facts (`cwd`, `source`, `session_id`, `model`, `project`) stay immutable in
  `usage_events`, so the vocabulary can be re-derived at any time via
  `mix blackbox.retag`.
  """

  require Logger

  @type facts :: %{
          optional(:source) => String.t() | nil,
          optional(:session_id) => String.t() | nil,
          optional(:cwd) => String.t() | nil,
          optional(:model) => String.t() | nil,
          optional(:project) => String.t() | nil
        }

  @default_rules_path "~/.blackbox/rules.yaml"

  # -------------------------------------------------------------------
  # Public API
  # -------------------------------------------------------------------

  @doc """
  Resolve tags for `facts`, optionally overriding with explicit `session_tags`.

  `session_tags` is the registered tag list for the event's session (or `nil` /
  `[]` when none) — a non-empty list short-circuits at precedence tier 1.
  """
  @spec resolve(facts(), [String.t()] | nil) :: [String.t()]
  def resolve(facts, session_tags \\ nil)

  def resolve(_facts, session_tags) when is_list(session_tags) and session_tags != [],
    do: session_tags

  def resolve(facts, _session_tags) when is_map(facts) do
    case first_matching_rule(rules(), facts) do
      nil -> default_tags(facts)
      tags -> tags
    end
  end

  @doc "Shipped-default tags (the historical lane attribution) for `facts`."
  @spec default_tags(facts()) :: [String.t()]
  def default_tags(facts) when is_map(facts) do
    cwd = Map.get(facts, :cwd)

    cond do
      is_binary(cwd) and String.contains?(cwd, "/.skeleton-crew/worktrees/") ->
        ["skeleton-crew"]

      is_binary(cwd) and oversight?(cwd) ->
        ["oversight"]

      true ->
        # Transcript harnesses (claude/codex) outside crew dirs are the
        # operator's own sessions. Sources with no cwd at all (litellm, push)
        # can't be interactive-by-location — default to the source name so
        # e.g. proxy traffic lands under "litellm" until a rule says better.
        case Map.get(facts, :source) do
          s when is_binary(s) and s not in ["claude", "codex", "skeleton-crew"] -> [s]
          _ -> ["interactive"]
        end
    end
  end

  @doc "Drop the cached parsed rules (tests)."
  @spec clear_cache() :: :ok
  def clear_cache do
    :persistent_term.erase({__MODULE__, :rules})
    :persistent_term.erase({__MODULE__, :warned})
    :ok
  end

  @doc "Resolved path to the rules file (config-driven)."
  @spec rules_path() :: String.t()
  def rules_path do
    (Application.get_env(:blackbox, :rules_path) || @default_rules_path) |> Path.expand()
  end

  # -------------------------------------------------------------------
  # Rules loading (persistent_term cache with mtime check)
  # -------------------------------------------------------------------

  @doc "Parsed, ordered rules. Cached in `:persistent_term` keyed on file mtime."
  @spec rules() :: [map()]
  def rules do
    path = rules_path()

    case File.stat(path, time: :posix) do
      {:ok, %File.Stat{mtime: mtime}} ->
        case :persistent_term.get({__MODULE__, :rules}, nil) do
          {^path, ^mtime, parsed} ->
            parsed

          _ ->
            parsed = parse_rules(path)
            :persistent_term.put({__MODULE__, :rules}, {path, mtime, parsed})
            parsed
        end

      {:error, _} ->
        # Missing file is the normal "no custom vocabulary yet" state — silent,
        # shipped defaults apply. (An unparseable file warns; see parse_rules/1.)
        []
    end
  end

  defp parse_rules(path) do
    case YamlElixir.read_from_file(path) do
      {:ok, list} when is_list(list) ->
        list |> Enum.map(&normalize_rule/1) |> Enum.reject(&is_nil/1)

      {:ok, _other} ->
        warn_once("rules file #{path} is not a YAML list — ignoring")
        []

      {:error, reason} ->
        warn_once("failed to parse rules file #{path}: #{inspect(reason)}")
        []
    end
  end

  defp normalize_rule(%{"match" => match, "tags" => tags})
       when is_map(match) and is_list(tags) do
    %{match: match, tags: Enum.map(tags, &to_string/1)}
  end

  defp normalize_rule(_), do: nil

  defp warn_once(msg) do
    if :persistent_term.get({__MODULE__, :warned}, nil) == nil do
      :persistent_term.put({__MODULE__, :warned}, true)
      Logger.warning("Blackbox.Tags: #{msg}")
    end

    :ok
  end

  # -------------------------------------------------------------------
  # Matching
  # -------------------------------------------------------------------

  defp first_matching_rule(rules, facts) do
    Enum.find_value(rules, fn %{match: match, tags: tags} ->
      if rule_matches?(match, facts), do: tags, else: nil
    end)
  end

  defp rule_matches?(match, facts) do
    match != %{} and Enum.all?(match, fn {key, pattern} -> match_key(key, pattern, facts) end)
  end

  defp match_key("cwd_glob", pattern, facts), do: glob?(pattern, Map.get(facts, :cwd))
  defp match_key("model", pattern, facts), do: glob?(pattern, Map.get(facts, :model))
  defp match_key("source", value, facts), do: exact?(value, Map.get(facts, :source))
  defp match_key("project", value, facts), do: exact?(value, Map.get(facts, :project))
  # Unknown match keys never match (fail closed).
  defp match_key(_key, _pattern, _facts), do: false

  defp exact?(value, fact) when is_binary(fact), do: to_string(value) == fact
  defp exact?(_value, _fact), do: false

  defp glob?(pattern, fact) when is_binary(fact) do
    Regex.match?(glob_regex(to_string(pattern)), fact)
  end

  defp glob?(_pattern, _fact), do: false

  # Compile a shell-style glob (`*` any run, `?` any char) into an anchored regex.
  defp glob_regex(pattern) do
    body =
      pattern
      |> String.graphemes()
      |> Enum.map_join(fn
        "*" -> ".*"
        "?" -> "."
        c -> Regex.escape(c)
      end)

    Regex.compile!("^" <> body <> "$")
  end

  defp oversight?(cwd) do
    String.contains?(cwd, "/.skeleton-crew/agents") or
      String.contains?(cwd, "/.skeleton-crew/admiral") or
      String.contains?(cwd, "/.skeleton-crew/monitor")
  end
end
