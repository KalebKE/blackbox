defmodule Blackbox.Ingest.SessionTags do
  @moduledoc """
  Ingest operator/hook tag registrations from `session-tags.jsonl` into the
  `session_tags` table.

  The `blackbox-tag` hook script appends one JSON line per registration —
  `{"source": ..., "session_id": ..., "tags": [...], "ts": ...}` — to
  `$BLACKBOX_DIR/session-tags.jsonl` (path from `:blackbox, :session_tags_path`,
  default `~/.blackbox/session-tags.jsonl`). This is a file drop so it works even
  when the blackbox server is down. Each line upserts `(source, session_id)`.

  The file is append-only, so scanning is byte-offset incremental (tracked in
  `ingest_offsets`, source `"session-tags"`, cursor_key = the file path) — the
  same scheme the transcript adapters use. Running this adapter FIRST in a pass
  means events ingested later in the same pass pick up newly-registered tags.
  """

  @behaviour Blackbox.Ingest.Scanner

  alias Blackbox.Ingest.Scanner
  alias Blackbox.Store

  require Logger

  @source "session-tags"
  @default_path "~/.blackbox/session-tags.jsonl"

  @impl true
  def source, do: @source

  @impl true
  def scan(opts \\ []) do
    path = opts[:path] || Application.get_env(:blackbox, :session_tags_path) || @default_path
    path = Path.expand(path)
    full? = Keyword.get(opts, :full, false)
    store_path = opts[:store_path] || Store.path()

    Store.with_conn(store_path, fn conn ->
      count = scan_file(conn, path, full?)
      Scanner.stamp_scan(conn, @source)
      %{source: @source, count: count}
    end)
  end

  defp scan_file(conn, path, full?) do
    case File.stat(path) do
      {:ok, %File.Stat{size: size}} ->
        offset = if full?, do: 0, else: saved_offset(conn, path)

        if offset >= size do
          0
        else
          do_scan_file(conn, path, offset, size)
        end

      {:error, _} ->
        0
    end
  end

  defp do_scan_file(conn, path, offset, size) do
    case read_from(path, offset, size - offset) do
      {:ok, chunk} ->
        {consumed, lines} = complete_lines(chunk)
        count = Enum.reduce(lines, 0, fn line, acc -> acc + apply_line(conn, line) end)
        Store.put_offset(conn, @source, path, offset + consumed)
        count

      {:error, reason} ->
        Logger.debug("SessionTags: read failed for #{path}: #{inspect(reason)}")
        0
    end
  end

  defp apply_line(conn, line) do
    case Jason.decode(line) do
      {:ok, %{"source" => source, "session_id" => session_id, "tags" => tags} = obj}
      when is_binary(source) and is_binary(session_id) and is_list(tags) ->
        Store.upsert_session_tags(
          conn,
          source,
          session_id,
          Enum.map(tags, &to_string/1),
          obj["ts"]
        )

        1

      _ ->
        0
    end
  end

  defp saved_offset(conn, path) do
    case Store.get_offset(conn, @source, path) do
      nil -> 0
      v -> String.to_integer(v)
    end
  end

  defp read_from(path, offset, len) do
    case :file.open(path, [:read, :binary, :raw]) do
      {:ok, fd} ->
        result =
          case :file.pread(fd, offset, len) do
            {:ok, data} -> {:ok, data}
            :eof -> {:ok, ""}
            {:error, _} = err -> err
          end

        :file.close(fd)
        result

      {:error, _} = err ->
        err
    end
  end

  defp complete_lines(chunk) do
    case :binary.matches(chunk, "\n") do
      [] ->
        {0, []}

      matches ->
        {last_nl, 1} = List.last(matches)
        consumed = last_nl + 1
        complete = binary_part(chunk, 0, consumed)
        {consumed, String.split(complete, "\n", trim: true)}
    end
  end
end
