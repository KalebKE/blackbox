defmodule Blackbox.Discipline do
  @moduledoc """
  Per-model discipline telemetry: does a model actually think and research
  when asked, or guess from memory?

  Reads the canonical store (`usage_events` v3 columns + `session_behavior`)
  plus `Blackbox.Queries.quality_by_model/1` (events.db, read-only) for the
  outcome anchors. Every signal here is hard telemetry — a fact about the
  session contract, never a vocabulary proxy.

  Harness scoping uses the `agent` column (`"codex"` / `"claude-code"`), NOT
  the attributed `source` — pipeline codex work is stored under
  `source="skeleton-crew"`, so `source` cannot identify the harness.

  ## Thresholds (UI-owned — documented here, deliberately NOT applied)

    * reasoning share floor: `0.05` — requested effort high/xhigh delivering a
      share below this is a refusal
    * thinking depth: `>= 2000` chars/turn healthy, `< 600` critical
      (claude-code#42796, signature correlation r=0.971)
    * edits-without-read bands: `6%` healthy anchor, `34%` guessing anchor

  The functions return raw shares/ratios so views can apply drift baselines
  and thresholds without this module taking an opinion.
  """

  alias Blackbox.{Queries, Sqlite, Store}

  @type window :: pos_integer() | :all

  @efforts ~w(low medium high xhigh)

  # -------------------------------------------------------------------
  # Signal 1 — reasoning token share × requested effort (codex)
  # -------------------------------------------------------------------

  @doc """
  Reasoning share per codex model × requested effort:
  `SUM(reasoning) / SUM(reasoning + output)` per cell, `nil` when the cell has
  no events. Rows sorted by total event volume, descending. A leading
  `"unspecified"` column appears only when events with no recorded effort
  exist in the window (pre-v3 history).
  """
  @spec reasoning_by_effort(window()) :: %{cols: [String.t()], rows: [map()]}
  def reasoning_by_effort(window \\ :all) do
    Store.with_conn(fn conn ->
      {clause, binds} = window_clause("ts", window)
      where = and_where(clause, "agent = 'codex' AND model IS NOT NULL")

      rows =
        Sqlite.query!(
          conn,
          """
          SELECT model, requested_effort, COUNT(*),
                 COALESCE(SUM(reasoning_tokens), 0), COALESCE(SUM(output_tokens), 0)
          FROM usage_events
          #{where}
          GROUP BY model, requested_effort
          """,
          binds
        )

      has_unspecified? = Enum.any?(rows, fn [_m, eff | _] -> is_nil(eff) end)
      cols = if has_unspecified?, do: ["unspecified" | @efforts], else: @efforts

      grouped = Enum.group_by(rows, fn [m | _] -> m end)

      model_rows =
        grouped
        |> Enum.map(fn {model, cells} ->
          by_effort =
            Map.new(cells, fn [_m, eff, n, r, o] -> {eff || "unspecified", {n, r, o}} end)

          %{
            model: model,
            total: cells |> Enum.map(fn [_m, _e, n | _] -> n end) |> Enum.sum(),
            cells: Enum.map(cols, fn col -> cell(Map.get(by_effort, col)) end)
          }
        end)
        |> Enum.sort_by(& &1.total, :desc)
        |> Enum.map(&Map.drop(&1, [:total]))

      %{cols: cols, rows: model_rows}
    end)
  end

  defp cell(nil), do: %{share: nil, n: 0}

  defp cell({n, reasoning, output}) do
    denom = reasoning + output
    share = if denom > 0, do: reasoning / denom, else: nil
    %{share: share, n: n}
  end

  # -------------------------------------------------------------------
  # Signal 2 — thinking depth vs turn ratio (claude)
  # -------------------------------------------------------------------

  @doc """
  Per claude model: `ratio` = share of assistant turns with a thinking block
  (0..1), `depth` = average chars per thinking turn, over events where the
  thinking facts were captured (`thinking_turns IS NOT NULL`).
  """
  @spec thinking_points(window()) :: [map()]
  def thinking_points(window \\ :all) do
    Store.with_conn(fn conn ->
      {clause, binds} = window_clause("ts", window)

      where =
        and_where(
          clause,
          "agent = 'claude-code' AND thinking_turns IS NOT NULL AND model IS NOT NULL"
        )

      conn
      |> Sqlite.query!(
        """
        SELECT model, COUNT(*),
               COALESCE(SUM(thinking_turns), 0), COALESCE(SUM(thinking_chars), 0)
        FROM usage_events
        #{where}
        GROUP BY model
        """,
        binds
      )
      |> Enum.map(fn [model, n, turns, chars] ->
        %{
          model: model,
          ratio: if(n > 0, do: turns / n, else: 0.0),
          depth: round(chars / max(turns, 1)),
          n: n
        }
      end)
      |> Enum.sort_by(& &1.n, :desc)
    end)
  end

  # -------------------------------------------------------------------
  # Signal 3 — edits without prior read (both harnesses)
  # -------------------------------------------------------------------

  @doc """
  Edits-without-prior-read percentage per `(model, source)` from
  `session_behavior` (sessions whose latest activity falls in the window).
  `n` is the total edits observed — treat small n as low-sample.
  """
  @spec edits_rows(window()) :: [map()]
  def edits_rows(window \\ :all) do
    Store.with_conn(fn conn ->
      {clause, binds} = window_clause("last_ts", window)
      where = and_where(clause, "model IS NOT NULL")

      conn
      |> Sqlite.query!(
        """
        SELECT model, source,
               COALESCE(SUM(edits_total), 0), COALESCE(SUM(edits_wo_read), 0)
        FROM session_behavior
        #{where}
        GROUP BY model, source
        """,
        binds
      )
      |> Enum.map(fn [model, source, total, wo_read] ->
        %{
          model: model,
          source: source,
          pct: 100.0 * wo_read / max(total, 1),
          n: total
        }
      end)
      |> Enum.sort_by(& &1.n, :desc)
    end)
  end

  # -------------------------------------------------------------------
  # Signal 4 — outcome anchors (crew events, ground truth)
  # -------------------------------------------------------------------

  @doc """
  Review/CI pass rates + rework per model, delegated to
  `Blackbox.Queries.quality_by_model/1` (crew runs only). `rework` =
  review failures + CI failures. This is the calibration target: process
  signals above earn their place only by correlating with these.
  """
  @spec outcome_rows(pos_integer()) :: [map()]
  def outcome_rows(window_days \\ 14) do
    window_days
    |> Queries.quality_by_model()
    |> Enum.map(fn q ->
      %{
        model: q.model,
        review_pass_rate: q.review_pass_rate,
        ci_pass_rate: q.ci_pass_rate,
        rework: (q.review_fail || 0) + (q.ci_fail || 0)
      }
    end)
  end

  # -------------------------------------------------------------------
  # Coverage matrix
  # -------------------------------------------------------------------

  @doc """
  Which signal each source can report — a rating that doesn't say which signal
  it rests on will mislead. Static by construction: coverage is a property of
  the harness formats, not of the data volume.
  """
  @spec coverage_matrix() :: [map()]
  def coverage_matrix do
    [
      %{
        source: "claude",
        signals: %{
          reasoning_share: :no,
          thinking_depth: :yes,
          edits_wo_read: :yes,
          outcomes: :yes
        },
        reasons: %{reasoning_share: "folded into output tokens"}
      },
      %{
        source: "codex",
        signals: %{
          reasoning_share: :yes,
          thinking_depth: :no,
          edits_wo_read: :partial,
          outcomes: :yes
        },
        reasons: %{
          thinking_depth: "reasoning content encrypted",
          edits_wo_read: "read detection approximate (argument mentions)"
        }
      },
      %{
        source: "litellm",
        signals: %{
          reasoning_share: :no,
          thinking_depth: :no,
          edits_wo_read: :no,
          outcomes: :no
        },
        reasons: %{
          reasoning_share: "logger does not report reasoning yet",
          thinking_depth: "no transcript",
          edits_wo_read: "no transcript",
          outcomes: "no work units"
        }
      }
    ]
  end

  # -------------------------------------------------------------------
  # Internals
  # -------------------------------------------------------------------

  # ISO8601 UTC strings sort lexicographically, so string >= is a time filter
  # (same convention as Blackbox.Metrics).
  defp window_clause(_col, :all), do: {"", []}

  defp window_clause(col, days) when is_integer(days) do
    cutoff =
      DateTime.utc_now()
      |> DateTime.add(-days * 86_400, :second)
      |> DateTime.to_iso8601()

    {"WHERE #{col} >= ?", [cutoff]}
  end

  defp and_where("", pred), do: "WHERE #{pred}"
  defp and_where("WHERE " <> rest, pred), do: "WHERE #{rest} AND #{pred}"
end
