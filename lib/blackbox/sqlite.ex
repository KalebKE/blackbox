defmodule Blackbox.Sqlite do
  @moduledoc """
  Shared low-level SQLite boundary.

  Ported from `Crew.Sqlite` (skeleton-crew). Applies project-wide
  pragmas, releases prepared statements in `after`, and retries bounded
  transient lock contention.

  Blackbox is a read-only reader of skeleton-crew's events.db, but this
  module keeps read AND write support so tests can build per-test fixture
  databases. The production read path always uses `open_readonly/1`.
  """

  alias Exqlite.Sqlite3

  @retry_attempts 6
  @retry_base_ms 10

  @write_pragmas [
    "PRAGMA journal_mode = WAL",
    "PRAGMA synchronous = NORMAL",
    "PRAGMA foreign_keys = ON",
    "PRAGMA busy_timeout = 10000"
  ]

  @read_pragmas [
    "PRAGMA foreign_keys = ON",
    "PRAGMA busy_timeout = 10000"
  ]

  @type conn :: Exqlite.Sqlite3.db()

  @spec open(String.t(), keyword()) :: {:ok, conn()} | {:error, term()}
  def open(path, opts \\ []) when is_binary(path) and is_list(opts) do
    mode = Keyword.get(opts, :mode, :readwrite)
    pragmas = Keyword.get(opts, :pragmas, :write)
    create_parent_dirs? = Keyword.get(opts, :create_parent_dirs, mode != :readonly)

    with :ok <- maybe_create_parent_dir(path, create_parent_dirs?),
         {:ok, conn} <- retry(fn -> Sqlite3.open(path, mode: exqlite_mode(mode)) end) do
      case apply_pragmas(conn, pragmas) do
        :ok ->
          {:ok, conn}

        {:error, reason} ->
          _ = close(conn)
          {:error, reason}
      end
    end
  end

  @spec open_readonly(String.t()) :: {:ok, conn()} | {:error, term()}
  def open_readonly(path) when is_binary(path) do
    open(path, mode: :readonly, pragmas: :read, create_parent_dirs: false)
  end

  @spec close(conn() | nil) :: :ok | {:error, term()}
  def close(conn), do: Sqlite3.close(conn)

  # Translate the caller-facing mode into the Exqlite `:mode` value. The bare
  # `:readwrite` atom does NOT create a missing file in this Exqlite version —
  # the write path (test fixtures) needs `[:readwrite, :create]`. `:readonly`
  # stays strictly read-only (never creates), preserving the guarantee that the
  # real events.db is only ever opened read-only.
  defp exqlite_mode(:readwrite), do: [:readwrite, :create]
  defp exqlite_mode(other), do: other

  @spec exec(conn(), String.t(), [term()]) :: {:ok, :done} | {:error, term()}
  def exec(conn, sql, bindings \\ []) when is_binary(sql) and is_list(bindings) do
    retry(fn ->
      with_statement(conn, sql, bindings, fn stmt ->
        drain_exec(conn, stmt)
      end)
    end)
  end

  @spec exec!(conn(), String.t(), [term()]) :: :ok
  def exec!(conn, sql, bindings \\ []) do
    case exec(conn, sql, bindings) do
      {:ok, :done} -> :ok
      {:error, reason} -> raise "sqlite exec failed: #{inspect(reason)}\nSQL: #{sql}"
    end
  end

  @spec query(conn(), String.t(), [term()]) :: {:ok, [[term()]]} | {:error, term()}
  def query(conn, sql, bindings \\ []) when is_binary(sql) and is_list(bindings) do
    retry(fn ->
      with_statement(conn, sql, bindings, fn stmt ->
        drain_rows(conn, stmt, [])
      end)
    end)
  end

  @spec query!(conn(), String.t(), [term()]) :: [[term()]]
  def query!(conn, sql, bindings \\ []) do
    case query(conn, sql, bindings) do
      {:ok, rows} -> rows
      {:error, reason} -> raise "sqlite query failed: #{inspect(reason)}\nSQL: #{sql}"
    end
  end

  @spec scalar(conn(), String.t(), [term()]) :: {:ok, term() | nil} | {:error, term()}
  def scalar(conn, sql, bindings \\ []) do
    case query(conn, sql, bindings) do
      {:ok, [[value | _] | _]} -> {:ok, value}
      {:ok, _} -> {:ok, nil}
      {:error, reason} -> {:error, reason}
    end
  end

  @spec scalar!(conn(), String.t(), [term()]) :: term() | nil
  def scalar!(conn, sql, bindings \\ []) do
    case scalar(conn, sql, bindings) do
      {:ok, value} -> value
      {:error, reason} -> raise "sqlite scalar failed: #{inspect(reason)}\nSQL: #{sql}"
    end
  end

  @spec transaction(conn(), (-> term())) :: {:ok, term()} | {:error, term()}
  def transaction(conn, fun) when is_function(fun, 0) do
    case exec(conn, "BEGIN IMMEDIATE", []) do
      {:ok, :done} ->
        try do
          case fun.() do
            {:error, reason} ->
              rollback(conn)
              {:error, reason}

            result ->
              case exec(conn, "COMMIT", []) do
                {:ok, :done} ->
                  {:ok, result}

                {:error, reason} ->
                  rollback(conn)
                  {:error, {:commit_failed, reason}}
              end
          end
        rescue
          e ->
            rollback(conn)
            {:error, {:exception, e.__struct__, Exception.message(e)}}
        catch
          kind, reason ->
            rollback(conn)
            {:error, {kind, reason}}
        end

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp rollback(conn) do
    _ = exec(conn, "ROLLBACK", [])
    :ok
  end

  defp maybe_create_parent_dir(":memory:", _), do: :ok
  defp maybe_create_parent_dir(_path, false), do: :ok

  defp maybe_create_parent_dir(path, true) do
    path
    |> Path.dirname()
    |> File.mkdir_p()
  end

  defp apply_pragmas(_conn, false), do: :ok
  defp apply_pragmas(conn, :write), do: apply_pragmas(conn, @write_pragmas)
  defp apply_pragmas(conn, :read), do: apply_pragmas(conn, @read_pragmas)

  defp apply_pragmas(conn, pragmas) when is_list(pragmas) do
    Enum.reduce_while(pragmas, :ok, fn pragma, :ok ->
      case exec(conn, pragma, []) do
        {:ok, :done} -> {:cont, :ok}
        {:error, reason} -> {:halt, {:error, {:pragma_failed, pragma, reason}}}
      end
    end)
  end

  defp with_statement(conn, sql, bindings, fun) do
    case Sqlite3.prepare(conn, sql) do
      {:ok, stmt} ->
        try do
          case Sqlite3.bind(stmt, bindings) do
            :ok -> fun.(stmt)
            {:error, reason} -> {:error, reason}
            other -> {:error, {:unexpected_bind_result, other}}
          end
        after
          _ = Sqlite3.release(conn, stmt)
        end

      {:error, reason} ->
        {:error, reason}
    end
  rescue
    e -> {:error, {:exception, e.__struct__, Exception.message(e)}}
  catch
    kind, reason -> {:error, {kind, reason}}
  end

  defp drain_exec(conn, stmt) do
    case Sqlite3.step(conn, stmt) do
      :done -> {:ok, :done}
      {:row, _row} -> drain_exec(conn, stmt)
      :busy -> {:error, :busy}
      {:error, reason} -> {:error, reason}
      other -> {:error, {:unexpected_step_result, other}}
    end
  end

  defp drain_rows(conn, stmt, acc) do
    case Sqlite3.step(conn, stmt) do
      {:row, row} -> drain_rows(conn, stmt, [row | acc])
      :done -> {:ok, Enum.reverse(acc)}
      :busy -> {:error, :busy}
      {:error, reason} -> {:error, reason}
      other -> {:error, {:unexpected_step_result, other}}
    end
  end

  defp retry(fun), do: retry(fun, 1)

  defp retry(fun, attempt) do
    case fun.() do
      {:error, reason} = error ->
        if transient?(reason) and attempt < @retry_attempts do
          Process.sleep(@retry_base_ms * attempt)
          retry(fun, attempt + 1)
        else
          error
        end

      other ->
        other
    end
  end

  defp transient?(:busy), do: true
  defp transient?(:locked), do: true
  defp transient?("busy"), do: true
  defp transient?("locked"), do: true

  defp transient?(reason) when is_binary(reason) do
    downcased = String.downcase(reason)
    String.contains?(downcased, "busy") or String.contains?(downcased, "locked")
  end

  defp transient?({:sqlite, reason}), do: transient?(reason)
  defp transient?({:error, reason}), do: transient?(reason)
  defp transient?(_reason), do: false
end
