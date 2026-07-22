defmodule Mix.Tasks.Blackbox.Retag do
  @moduledoc """
  Re-derive all tag tables from stored facts + the current vocabulary.

  Deletes `usage_event_tags` / `work_unit_tags` and re-resolves every event from
  its immutable facts (`cwd`, `source`, `session_id`, `model`, `project`) against
  the current `session_tags` and `rules.yaml`. Events with NULL `cwd` (pre-v2
  rows) keep their migration-derived tags unless a `session_tags` row matches.
  Raw `usage_events` / `work_units` are never modified.

  Run this after editing `~/.blackbox/rules.yaml` or registering new session
  tags — vocabulary changes are cheap.

      mix blackbox.retag
  """
  use Mix.Task

  @shortdoc "Re-derive blackbox tag tables from stored facts + current rules"

  @impl true
  def run(_args) do
    Application.load(:blackbox)
    {:ok, _} = Application.ensure_all_started(:exqlite)
    {:ok, _} = Application.ensure_all_started(:yaml_elixir)

    IO.puts("Blackbox retag → #{Blackbox.Store.path()}")

    result = Blackbox.Retag.run()

    IO.puts(
      "  events re-resolved: #{result.events_reresolved}, kept (NULL cwd): #{result.events_kept}, " <>
        "work_units re-tagged: #{result.work_units_retagged}"
    )
  end
end
