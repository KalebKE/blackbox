defmodule Blackbox.Ingest.Runner do
  @moduledoc """
  Shared scan loop for all ingest adapters.

  Models skeleton-crew's `Crew.UsageMeter` loop: an async backfill on boot, a
  rescan every 2 minutes, and single-flight coalescing (a scan requested while
  one is running is folded into one follow-up pass — no scan storms).

  Adapters are `Blackbox.Ingest.Scanner` implementations, listed in
  `:blackbox, :ingest_scanners` (defaults to the claude/codex/skeleton-crew
  trio). New sources (litellm, push) slot in by adding their module here.

  The runner is only supervised when `:blackbox, :ingest_enabled` is true and we
  are not in `:test` (transcript/events scans must never run during `mix test`).
  """

  use GenServer

  require Logger

  @rescan_ms :timer.minutes(2)

  # SessionTags runs FIRST so events ingested later in the same pass pick up
  # tag registrations dropped since the previous scan.
  @default_scanners [
    Blackbox.Ingest.SessionTags,
    Blackbox.Ingest.ClaudeTranscripts,
    Blackbox.Ingest.CodexSessions,
    Blackbox.Ingest.SkeletonCrew,
    Blackbox.Ingest.Litellm
  ]

  # -------------------------------------------------------------------
  # Public API
  # -------------------------------------------------------------------

  def start_link(opts) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  @doc "Request an async rescan (coalesced if one is running)."
  def rescan(server \\ __MODULE__), do: GenServer.cast(server, :rescan)

  @doc "Run one scan pass synchronously and return per-adapter summaries."
  def scan_now(server \\ __MODULE__, timeout \\ :timer.minutes(30)) do
    GenServer.call(server, :scan_now, timeout)
  end

  @doc "Whether the initial backfill has completed."
  def ready?(server \\ __MODULE__), do: GenServer.call(server, :ready?)

  @doc "Scanner modules used by this runner (config-driven)."
  def scanners, do: Application.get_env(:blackbox, :ingest_scanners, @default_scanners)

  @doc """
  Run every configured scanner once (full or incremental). Pure function form
  used by the boot backfill mix task and tests — no GenServer required.
  """
  @spec run_all(keyword()) :: [map()]
  def run_all(opts \\ []) do
    full? = Keyword.get(opts, :full, false)

    Enum.map(scanners(), fn mod ->
      try do
        mod.scan(full: full?)
      rescue
        e ->
          Logger.warning("Ingest #{inspect(mod)} failed: #{inspect(e)}")
          %{source: safe_source(mod), count: 0, error: inspect(e)}
      end
    end)
  end

  # -------------------------------------------------------------------
  # GenServer
  # -------------------------------------------------------------------

  @impl true
  def init(opts) do
    state = %{
      scanning?: false,
      pending?: false,
      backfilled?: false,
      auto: Keyword.get(opts, :auto, true)
    }

    if state.auto do
      send(self(), :backfill)
      schedule_rescan()
    end

    {:ok, state}
  end

  @impl true
  def handle_info(:backfill, state) do
    {:noreply, kick_scan(state, true)}
  end

  @impl true
  def handle_info(:rescan, state) do
    schedule_rescan()
    {:noreply, kick_scan(state, false)}
  end

  @impl true
  def handle_info({:scan_done, summaries, was_backfill}, state) do
    total = Enum.reduce(summaries, 0, fn s, acc -> acc + Map.get(s, :count, 0) end)
    Logger.info("Blackbox ingest scan done: #{total} rows across #{length(summaries)} adapters")

    state = %{state | scanning?: false, backfilled?: state.backfilled? or was_backfill}

    if state.pending? do
      {:noreply, kick_scan(%{state | pending?: false}, false)}
    else
      {:noreply, state}
    end
  end

  @impl true
  def handle_info(_msg, state), do: {:noreply, state}

  @impl true
  def handle_cast(:rescan, state), do: {:noreply, kick_scan(state, false)}

  @impl true
  def handle_call(:scan_now, _from, state) do
    summaries = run_all(full: not state.backfilled?)
    {:reply, summaries, %{state | backfilled?: true}}
  end

  @impl true
  def handle_call(:ready?, _from, state), do: {:reply, state.backfilled?, state}

  # -------------------------------------------------------------------
  # Single-flight orchestration
  # -------------------------------------------------------------------

  defp kick_scan(%{scanning?: true} = state, _full?), do: %{state | pending?: true}

  defp kick_scan(state, full?) do
    parent = self()

    Task.start(fn ->
      summaries = run_all(full: full?)
      send(parent, {:scan_done, summaries, full?})
    end)

    %{state | scanning?: true}
  end

  defp schedule_rescan, do: Process.send_after(self(), :rescan, @rescan_ms)

  defp safe_source(mod) do
    try do
      mod.source()
    rescue
      _ -> inspect(mod)
    end
  end
end
