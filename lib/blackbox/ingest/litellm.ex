defmodule Blackbox.Ingest.Litellm do
  @moduledoc """
  Ingest the OMEGA litellm proxy's spend log into `usage_events`.

  The proxy-side half lives OUTSIDE this repo: `~/.omega/blackbox_logger.py`
  (a litellm `CustomLogger` registered in `~/.omega/litellm-config.yaml`)
  appends one JSON line per successful completion to
  `~/.omega/blackbox-usage.jsonl`:

      {"ts": ..., "model": ..., "litellm_call_id": ..., "cost_usd": ...,
       "input_tokens": N, "output_tokens": N, "cache_read_tokens": N}

  This covers every model routed through the proxy — Gemini today, any
  local/OpenAI-compatible model later — without blackbox knowing the vendor.
  File-drop keeps it working while the blackbox server is down; scanning is
  byte-offset incremental like the other adapters. `cost_usd` is litellm's own
  computed cost and is stored as `cost_usd_reported` (it takes precedence over
  rate-table pricing in Metrics).

  Proxy events carry no cwd/session, so tags resolve to the source-name default
  (`litellm`) unless a rules-file entry (e.g. `match: {model: "gemini-*"}`)
  says otherwise.
  """

  @behaviour Blackbox.Ingest.Scanner

  alias Blackbox.Ingest.Scanner
  alias Blackbox.{Store, Tags}

  require Logger

  @source "litellm"
  @default_path "~/.omega/blackbox-usage.jsonl"

  @impl true
  def source, do: @source

  @impl true
  def scan(opts \\ []) do
    path = opts[:path] || Application.get_env(:blackbox, :litellm_log_path) || @default_path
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
        rows = lines |> Enum.map(&to_row(&1, path)) |> Enum.reject(&is_nil/1)
        count = Store.insert_usage_events(conn, rows)
        Store.put_offset(conn, @source, path, offset + consumed)
        count

      {:error, reason} ->
        Logger.debug("Litellm: read failed for #{path}: #{inspect(reason)}")
        0
    end
  end

  defp to_row(line, path) do
    case Jason.decode(line) do
      {:ok, %{"model" => model} = obj} when is_binary(model) ->
        facts = %{source: @source, session_id: nil, cwd: nil, model: model, project: nil}

        %{
          ts: obj["ts"] || Scanner.now_iso(),
          source: @source,
          lane: nil,
          agent: @source,
          model: model,
          session_id: nil,
          project: nil,
          input_tokens: int(obj["input_tokens"]),
          output_tokens: int(obj["output_tokens"]),
          cache_read_tokens: int(obj["cache_read_tokens"]),
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: num(obj["cost_usd"]),
          work_ref: nil,
          raw_ref: path,
          cwd: nil,
          dedup_key: dedup_key(obj, line),
          tags: Tags.resolve(facts, nil)
        }

      _ ->
        nil
    end
  end

  defp dedup_key(%{"litellm_call_id" => id}, _line) when is_binary(id) and id != "",
    do: "litellm:" <> id

  defp dedup_key(_obj, line),
    do: "litellm:sha:" <> (:crypto.hash(:sha256, line) |> Base.encode16(case: :lower))

  defp int(n) when is_integer(n), do: n
  defp int(n) when is_float(n), do: trunc(n)
  defp int(_), do: 0

  defp num(n) when is_number(n), do: n * 1.0
  defp num(_), do: nil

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
