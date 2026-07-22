defmodule Blackbox.DB do
  @moduledoc """
  Read-only connection boundary onto skeleton-crew's event store.

  Blackbox NEVER writes this database. `with_conn/1` opens the configured
  events.db in `:readonly` mode via `Blackbox.Sqlite.open_readonly/1`, runs
  the fun, and closes the connection in `after`. Because skeleton-crew keeps
  the DB in WAL mode, concurrent cross-process reads are safe alongside the
  live writer.

  `path/0` resolves `Application.get_env(:blackbox, :events_db_path)`,
  defaulting to `~/.skeleton-crew/events.db`. Tests override the env per-test
  to point at a tmp fixture DB.
  """

  @doc """
  Resolve the events.db path. Config-driven; defaults to the real store.
  """
  @spec path() :: String.t()
  def path do
    Application.get_env(:blackbox, :events_db_path) ||
      Path.expand("~/.skeleton-crew/events.db")
  end

  @doc """
  Open the events.db read-only, run `fun` against the connection, close it.

  Returns `{:ok, result}` on success, `{:error, reason}` when the DB is
  missing/unreachable or `fun` raises. Callers (the read-only LiveViews)
  pattern-match and fall back to empty views on `{:error, _}`.
  """
  @spec with_conn((Blackbox.Sqlite.conn() -> result)) :: {:ok, result} | {:error, term()}
        when result: term()
  def with_conn(fun) when is_function(fun, 1) do
    path = path()

    cond do
      is_nil(path) ->
        {:error, :no_db_path}

      not File.exists?(path) ->
        {:error, :no_db}

      true ->
        case Blackbox.Sqlite.open_readonly(path) do
          {:ok, conn} ->
            try do
              {:ok, fun.(conn)}
            rescue
              e -> {:error, e}
            after
              Blackbox.Sqlite.close(conn)
            end

          {:error, reason} ->
            {:error, reason}
        end
    end
  end
end
