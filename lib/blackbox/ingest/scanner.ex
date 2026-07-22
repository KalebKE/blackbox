defmodule Blackbox.Ingest.Scanner do
  @moduledoc """
  Behaviour for a blackbox ingest adapter.

  Each adapter is a pull-based scanner: it reads some external source
  (transcripts, events.db, a spend log, …) and writes canonical rows into
  `Blackbox.Store` — blackbox's OWN db, the only thing it ever writes. Adapters
  are offset-tracked (resumable) via `ingest_offsets` so rescans are cheap.

  This behaviour keeps the source-neutral contract: 3b's litellm + push API
  adapters implement the same two callbacks and slot into the runner as just
  another source, no changes to the runner or metrics.
  """

  @doc "Stable source identifier used for offset tracking + coverage."
  @callback source() :: String.t()

  @doc """
  Run one scan pass. `opts` may include `:store_path`, source-specific roots,
  and `:full` (ignore saved offsets). Returns a summary map that MUST include
  `:source` and `:count` (rows written this pass).
  """
  @callback scan(opts :: keyword()) :: map()

  @doc "Timestamp helper shared by adapters for the `last_scan_at` cursor."
  @spec now_iso() :: String.t()
  def now_iso, do: DateTime.utc_now() |> DateTime.to_iso8601()

  @doc "Record the last-scan time for an adapter (coverage chip)."
  @spec stamp_scan(Blackbox.Sqlite.conn(), String.t()) :: :ok
  def stamp_scan(conn, source) do
    Blackbox.Store.put_offset(conn, source, "last_scan_at", now_iso())
  end
end
