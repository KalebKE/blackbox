defmodule Blackbox.Points do
  @moduledoc """
  Deterministic, layered story-point resolver.

  Three layers, highest precedence first. `resolve/1` returns `{points, method}`
  or `nil`, where `method ∈ ~w(explicit label estimated)`:

    1. **explicit** — markdown markers `**N SP**` / `**Points:** N` in the issue
       body (same regexes as `Blackbox.StoryPoints`).
    2. **label** — an effort label (low/xs→1, small/s→2, medium/m→3, high/l→5,
       xhigh/xl→8).
    3. **estimated** — diff-size buckets over `{files_changed,
       insertions+deletions}`; the point value is the MAX of the two
       dimensions' buckets. Growing a diff never lowers the estimate
       (monotonic — property-tested).

  Pure functions; no I/O. Adapters gather the raw inputs (body/label/diff) and
  call `resolve/1`.
  """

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

  # Diff-size buckets. Each entry is {max_files, max_lines, points}; the first
  # matching (inclusive) threshold wins per dimension. `else → 8`.
  @files_buckets [{2, 1.0}, {5, 2.0}, {10, 3.0}, {20, 5.0}]
  @lines_buckets [{50, 1.0}, {200, 2.0}, {600, 3.0}, {2000, 5.0}]
  @max_bucket 8.0

  @type method :: :explicit | :label | :estimated
  @type diff :: %{
          optional(:files_changed) => integer(),
          optional(:insertions) => integer(),
          optional(:deletions) => integer()
        }

  @doc """
  Resolve points from a layered input map. Recognized keys:

    * `:body`  — issue body markdown (explicit layer)
    * `:label` — effort label string (label layer)
    * `:diff`  — `%{files_changed:, insertions:, deletions:}` (estimated layer)

  Returns `{points, method}` or `nil` (nothing resolved / no deliverable diff).
  """
  @spec resolve(map()) :: {float(), method()} | nil
  def resolve(input) when is_map(input) do
    explicit(Map.get(input, :body)) ||
      label(Map.get(input, :label)) ||
      estimated(Map.get(input, :diff))
  end

  @doc "Explicit-marker layer. `{points, :explicit}` or `nil`."
  @spec explicit(String.t() | nil) :: {float(), :explicit} | nil
  def explicit(body) when is_binary(body) do
    cond do
      m = Regex.run(~r/\*\*(\d+(?:\.\d+)?)\s*SP\*\*/i, body) ->
        {elem(Float.parse(Enum.at(m, 1)), 0), :explicit}

      m = Regex.run(~r/\*\*Points:\*\*\s*(\d+(?:\.\d+)?)/i, body) ->
        {elem(Float.parse(Enum.at(m, 1)), 0), :explicit}

      true ->
        nil
    end
  end

  def explicit(_), do: nil

  @doc "Effort-label layer. `{points, :label}` or `nil`."
  @spec label(String.t() | nil) :: {float(), :label} | nil
  def label(effort) when is_binary(effort) do
    case Map.get(@effort_to_sp, String.downcase(effort)) do
      nil -> nil
      pts -> {pts, :label}
    end
  end

  def label(_), do: nil

  @doc """
  Diff-size heuristic layer. `{points, :estimated}` or `nil` when there is no
  deliverable diff (all-zero / missing → tokens stay fleet overhead).
  """
  @spec estimated(diff() | nil) :: {float(), :estimated} | nil
  def estimated(diff) when is_map(diff) do
    files = nn(Map.get(diff, :files_changed))
    lines = nn(Map.get(diff, :insertions)) + nn(Map.get(diff, :deletions))

    if files <= 0 and lines <= 0 do
      nil
    else
      pts = max(bucket(files, @files_buckets), bucket(lines, @lines_buckets))
      {pts, :estimated}
    end
  end

  def estimated(_), do: nil

  defp bucket(value, thresholds) do
    Enum.find_value(thresholds, @max_bucket, fn {max, pts} ->
      if value <= max, do: pts, else: false
    end)
  end

  defp nn(n) when is_integer(n) and n >= 0, do: n
  defp nn(n) when is_number(n), do: max(trunc(n), 0)
  defp nn(_), do: 0
end
