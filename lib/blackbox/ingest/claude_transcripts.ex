defmodule Blackbox.Ingest.ClaudeTranscripts do
  @moduledoc """
  Ingest Claude Code transcripts (`{root}/projects/**/*.jsonl`) into
  `usage_events`.

  Ported from skeleton-crew's `Crew.UsageMeter.ClaudeScanner` +
  `Crew.UsageMeter.Attribution`. For every billed assistant message it emits one
  `usage_events` row, deduped on `message.id <> ":" <> requestId` (the same
  scheme crew uses — a message reappears across resumed/forked transcripts).
  Lane/source/work_ref/project come from the `cwd` via
  `Blackbox.Ingest.Attribution`.

  Incremental: each file's byte offset is persisted in `ingest_offsets`
  (source `"claude"`, cursor_key = the file path). Transcripts are append-only,
  so a rescan reads only the bytes past the saved offset.
  """

  @behaviour Blackbox.Ingest.Scanner

  alias Blackbox.Ingest.{Attribution, Scanner}
  alias Blackbox.Store

  require Logger

  @source "claude"
  @default_root "~/.claude/projects"

  @impl true
  def source, do: @source

  @impl true
  def scan(opts \\ []) do
    root = (opts[:root] || @default_root) |> Path.expand()
    full? = Keyword.get(opts, :full, false)
    store_path = opts[:store_path] || Store.path()

    files = list_transcripts(root)

    Store.with_conn(store_path, fn conn ->
      summary =
        Enum.reduce(
          files,
          %{source: @source, files: length(files), scanned_files: 0, count: 0},
          fn path, acc ->
            # Independent size-guarded pass; cheap no-op on unchanged files.
            Blackbox.Ingest.Behavior.run(conn, :claude, path)

            case scan_file(conn, path, full?) do
              {:skip, _} -> acc
              {:ok, n} -> %{acc | scanned_files: acc.scanned_files + 1, count: acc.count + n}
            end
          end
        )

      Scanner.stamp_scan(conn, @source)
      summary
    end)
  end

  @doc false
  def list_transcripts(root), do: Path.wildcard(Path.join(root, "**/*.jsonl"))

  # --- per-file incremental scan ---

  defp scan_file(conn, path, full?) do
    with {:ok, %File.Stat{size: size}} <- File.stat(path) do
      offset = if full?, do: 0, else: saved_offset(conn, path)

      cond do
        offset >= size ->
          {:skip, :no_new_bytes}

        true ->
          do_scan_file(conn, path, offset, size)
      end
    else
      _ -> {:skip, :stat_failed}
    end
  end

  defp do_scan_file(conn, path, offset, size) do
    case read_from(path, offset, size - offset) do
      {:ok, chunk} ->
        {consumed, lines} = complete_lines(chunk)

        rows =
          lines
          |> Enum.flat_map(&parse_line/1)
          |> Enum.map(&Map.put(&1, :tags, tags_for(conn, &1)))

        inserted = Store.insert_usage_events(conn, rows)
        Store.put_offset(conn, @source, path, offset + consumed)
        {:ok, inserted}

      {:error, reason} ->
        Logger.debug("ClaudeTranscripts: read failed for #{path}: #{inspect(reason)}")
        {:skip, :read_failed}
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

  @doc false
  def parse_line(line) do
    case Jason.decode(line) do
      {:ok, %{"type" => "assistant", "message" => msg} = obj} when is_map(msg) ->
        row_from(obj, msg)

      _ ->
        []
    end
  end

  defp row_from(obj, msg) do
    usage = msg["usage"]
    msg_id = msg["id"]
    request_id = obj["requestId"]
    model = msg["model"]

    if is_map(usage) and is_binary(msg_id) and is_binary(request_id) and billable_model?(model) do
      input = num(usage["input_tokens"])
      cache_read = num(usage["cache_read_input_tokens"])
      cache_write = num(usage["cache_creation_input_tokens"])
      output = num(usage["output_tokens"])

      attr = Attribution.classify(obj["cwd"], @source)
      {thinking_chars, thinking_turns} = thinking_stats(msg["content"])

      [
        %{
          ts: obj["timestamp"],
          source: attr.source,
          lane: attr.lane,
          agent: "claude-code",
          model: model,
          session_id: obj["sessionId"] || obj["session_id"],
          project: attr.project,
          input_tokens: input,
          output_tokens: output,
          cache_read_tokens: cache_read,
          cache_write_tokens: cache_write,
          reasoning_tokens: 0,
          thinking_chars: thinking_chars,
          thinking_turns: thinking_turns,
          cost_usd_reported: nil,
          work_ref: attr.work_ref,
          raw_ref: obj["cwd"],
          cwd: obj["cwd"],
          dedup_key: @source <> ":" <> msg_id <> ":" <> request_id
        }
      ]
    else
      []
    end
  end

  # Thinking blocks are transcript ground truth for Claude (the API folds
  # thinking into output_tokens, so chars-per-turn is the depth signal).
  # Returns {total thinking chars, 1 if the message thought at all else 0}.
  defp thinking_stats(content) when is_list(content) do
    chars =
      content
      |> Enum.filter(&(is_map(&1) and &1["type"] == "thinking"))
      |> Enum.reduce(0, fn block, acc ->
        case block["thinking"] do
          t when is_binary(t) -> acc + String.length(t)
          _ -> acc
        end
      end)

    {chars, if(chars > 0, do: 1, else: 0)}
  end

  defp thinking_stats(_), do: {0, 0}

  # Resolve tags for a parsed row: explicit session tags (keyed on the event's
  # stored source + session_id) win, else rules/defaults over the raw facts.
  defp tags_for(conn, row) do
    source = row[:source]
    session_id = row[:session_id]
    session_tags = Store.get_session_tags(conn, source, session_id)

    Blackbox.Tags.resolve(
      %{
        source: source,
        session_id: session_id,
        cwd: row[:cwd],
        model: row[:model],
        project: row[:project]
      },
      session_tags
    )
  end

  defp billable_model?(model) when is_binary(model), do: model != "" and model != "<synthetic>"
  defp billable_model?(_), do: false

  defp num(n) when is_integer(n), do: n
  defp num(n) when is_float(n), do: trunc(n)
  defp num(_), do: 0
end
