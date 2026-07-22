defmodule Mix.Tasks.Blackbox.Backfill do
  @moduledoc """
  Run a one-shot ingest backfill across all adapters (claude/codex/skeleton-crew).

  Reads the real transcript trees + events.db (read-only) and writes the
  canonical `~/.blackbox/blackbox.db`. Prints per-adapter row counts + the
  points-method split for the skeleton-crew adapter. Does NOT boot Phoenix —
  only the SQLite + pricing dependencies are started.

      mix blackbox.backfill          # incremental
      mix blackbox.backfill --full   # ignore saved offsets, re-read everything
  """
  use Mix.Task

  @shortdoc "Run a one-shot blackbox ingest backfill across all adapters"

  @impl true
  def run(args) do
    {opts, _, _} = OptionParser.parse(args, switches: [full: :boolean])
    full? = Keyword.get(opts, :full, false)

    # Load app config env (paths, overrides) without starting the supervision
    # tree (no Phoenix, no port bind).
    Application.load(:blackbox)
    {:ok, _} = Application.ensure_all_started(:exqlite)
    {:ok, _} = Application.ensure_all_started(:yaml_elixir)

    # Seed model_rates from pricing.yaml so downstream metrics can price tokens.
    {:ok, _rates} = Blackbox.Rates.start_link([])

    IO.puts("Blackbox backfill (full=#{full?}) → #{Blackbox.Store.path()}")

    summaries = Blackbox.Ingest.Runner.run_all(full: full?)

    Enum.each(summaries, fn s ->
      base = "  #{Map.get(s, :source)}: #{Map.get(s, :count, 0)} rows"

      case Map.get(s, :methods) do
        %{} = m ->
          IO.puts(
            base <>
              " (explicit #{m.explicit}, label #{m.label}, estimated #{m.estimated}, none #{m.none})"
          )

        _ ->
          IO.puts(base)
      end
    end)

    totals = Blackbox.Metrics.totals()
    IO.puts("Store totals: #{totals.usage_events} usage_events, #{totals.work_units} work_units")
  end
end
