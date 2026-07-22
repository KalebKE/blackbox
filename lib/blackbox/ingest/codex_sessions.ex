defmodule Blackbox.Ingest.CodexSessions do
  @moduledoc """
  Ingest Codex rollouts (`{root}/**/rollout-*.jsonl`) into `usage_events`.

  Ported from skeleton-crew's `Crew.CodexSessionScanner.parse_rollout` +
  `Crew.UsageMeter.CodexScanner`. A Codex rollout is ONE session whose
  `total_token_usage` is **cumulative** (read from the LAST `token_count`
  event). `cwd` comes from `session_meta.payload.cwd`, `model` from
  `turn_context.payload.model`.

  Because `usage_events` is append-only (dedup on `dedup_key`, `INSERT OR
  IGNORE` — never REPLACE), a growing session is folded as **deltas**: each scan
  computes the token delta since the last recorded cumulative for that session
  (tracked in `ingest_offsets`, cursor_key = session id) and inserts one
  `usage_event` for the delta. The dedup_key embeds the cumulative total, so
  re-scanning an unchanged session is a no-op.

  Token normalization matches Claude semantics: `input_tokens` is the *uncached*
  input (`total_token_usage.input_tokens` includes cached, so it's subtracted),
  `cache_read_tokens` is the cached bucket, `output_tokens` and
  `reasoning_tokens` are kept separate (the rate table folds reasoning into the
  output rate).
  """

  @behaviour Blackbox.Ingest.Scanner

  alias Blackbox.Ingest.{Attribution, Scanner}
  alias Blackbox.Store

  require Logger

  @source "codex"
  @default_root "~/.codex/sessions"

  @impl true
  def source, do: @source

  @impl true
  def scan(opts \\ []) do
    root = (opts[:root] || @default_root) |> Path.expand()
    full? = Keyword.get(opts, :full, false)
    store_path = opts[:store_path] || Store.path()

    files = list_rollouts(root)

    Store.with_conn(store_path, fn conn ->
      summary =
        Enum.reduce(
          files,
          %{source: @source, files: length(files), scanned_files: 0, count: 0},
          fn path, acc ->
            # Independent size-guarded pass; cheap no-op on unchanged files.
            Blackbox.Ingest.Behavior.run(conn, :codex, path)

            case scan_file(conn, path, full?) do
              :skip -> acc
              {:ok, n} -> %{acc | scanned_files: acc.scanned_files + 1, count: acc.count + n}
            end
          end
        )

      Scanner.stamp_scan(conn, @source)
      summary
    end)
  end

  @doc false
  def list_rollouts(root), do: Path.wildcard(Path.join(root, "**/rollout-*.jsonl"))

  defp scan_file(conn, path, full?) do
    case parse_rollout(path) do
      {:ok, parsed} ->
        session_id = parsed.id || path
        cumulative = normalized_cumulative(parsed)
        saved = saved_cumulative(conn, session_id)
        last = if full?, do: zero_cumulative(), else: saved
        # Whole-file parse usually yields the effort directly; the cursor copy
        # covers any future partial-read path and keeps the value inspectable.
        effort = parsed.effort || saved.effort
        cumulative = Map.put(cumulative, :effort, effort)
        delta = delta(cumulative, last)

        if empty_delta?(delta) do
          # Still update cursor (idempotent) so future scans see no change.
          put_cumulative(conn, session_id, cumulative)
          :skip
        else
          base = row(parsed, session_id, delta, cumulative, effort)
          tagged = Map.put(base, :tags, tags_for(conn, base))
          n = Store.insert_usage_events(conn, [tagged])
          put_cumulative(conn, session_id, cumulative)
          {:ok, n}
        end

      :skip ->
        :skip
    end
  end

  defp row(parsed, session_id, delta, cumulative, effort) do
    attr = Attribution.classify(parsed.cwd, @source)
    total = cumulative.uncached + cumulative.cached + cumulative.output + cumulative.reasoning

    %{
      ts: parsed.timestamp,
      source: attr.source,
      lane: attr.lane,
      agent: "codex",
      model: parsed.model,
      session_id: session_id,
      project: attr.project,
      input_tokens: delta.uncached,
      output_tokens: delta.output,
      cache_read_tokens: delta.cached,
      cache_write_tokens: 0,
      reasoning_tokens: delta.reasoning,
      requested_effort: effort,
      cost_usd_reported: nil,
      work_ref: attr.work_ref,
      raw_ref: parsed.cwd,
      cwd: parsed.cwd,
      dedup_key: @source <> ":" <> session_id <> ":" <> Integer.to_string(total)
    }
  end

  # Resolve tags for a parsed row: explicit session tags win, else rules/defaults.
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

  # --- cumulative cursor tracking ---

  defp normalized_cumulative(parsed) do
    uncached = max(parsed.input_tokens - parsed.cached_input_tokens, 0)

    %{
      uncached: uncached,
      cached: parsed.cached_input_tokens,
      output: parsed.output_tokens,
      reasoning: parsed.reasoning_tokens
    }
  end

  defp zero_cumulative, do: %{uncached: 0, cached: 0, output: 0, reasoning: 0, effort: nil}

  defp delta(cur, last) do
    %{
      uncached: max(cur.uncached - last.uncached, 0),
      cached: max(cur.cached - last.cached, 0),
      output: max(cur.output - last.output, 0),
      reasoning: max(cur.reasoning - last.reasoning, 0)
    }
  end

  defp empty_delta?(d),
    do: d.uncached == 0 and d.cached == 0 and d.output == 0 and d.reasoning == 0

  defp saved_cumulative(conn, session_id) do
    case Store.get_offset(conn, @source, session_id) do
      nil ->
        zero_cumulative()

      v ->
        # 5th field (requested effort) is optional for backward compatibility
        # with pre-v3 4-field cursors.
        case String.split(v, ",") do
          [u, c, o, r] ->
            %{uncached: to_i(u), cached: to_i(c), output: to_i(o), reasoning: to_i(r), effort: nil}

          [u, c, o, r, eff] ->
            %{
              uncached: to_i(u),
              cached: to_i(c),
              output: to_i(o),
              reasoning: to_i(r),
              effort: if(eff == "", do: nil, else: eff)
            }

          _ ->
            zero_cumulative()
        end
    end
  end

  defp put_cumulative(conn, session_id, c) do
    base = "#{c.uncached},#{c.cached},#{c.output},#{c.reasoning}"
    cursor = if c[:effort], do: base <> "," <> c.effort, else: base
    Store.put_offset(conn, @source, session_id, cursor)
  end

  defp to_i(s) do
    case Integer.parse(s) do
      {n, _} -> n
      _ -> 0
    end
  end

  # --- rollout parsing (self-contained port of CodexSessionScanner) ---

  @doc false
  def parse_rollout(path) when is_binary(path) do
    records =
      path
      |> File.stream!([], :line)
      |> Stream.map(&decode_line/1)
      |> Stream.reject(&is_nil/1)
      |> Enum.to_list()

    cwd = extract_cwd(records)
    final = extract_final_token_count(records)

    cond do
      is_nil(cwd) ->
        :skip

      is_nil(final) ->
        :skip

      true ->
        {:ok,
         %{
           id: extract_session_id(records),
           cwd: cwd,
           model: extract_model(records),
           effort: extract_effort(records),
           input_tokens: final.input_tokens,
           cached_input_tokens: final.cached_input_tokens,
           output_tokens: final.output_tokens,
           reasoning_tokens: final.reasoning_tokens,
           timestamp: extract_timestamp(records)
         }}
    end
  rescue
    e ->
      Logger.debug("CodexSessions: parse failed for #{path}: #{inspect(e)}")
      :skip
  end

  defp decode_line(line) do
    case Jason.decode(String.trim(line)) do
      {:ok, map} when is_map(map) -> map
      _ -> nil
    end
  end

  defp extract_session_id(records) do
    Enum.find_value(records, fn
      %{"type" => "session_meta", "payload" => %{"id" => id}} when is_binary(id) -> id
      _ -> nil
    end)
  end

  defp extract_timestamp(records) do
    Enum.find_value(records, fn
      %{"type" => "session_meta", "timestamp" => ts} when is_binary(ts) -> ts
      %{"type" => "session_meta", "payload" => %{"timestamp" => ts}} when is_binary(ts) -> ts
      _ -> nil
    end)
  end

  defp extract_cwd(records) do
    Enum.find_value(records, fn
      %{"type" => "session_meta", "payload" => %{"cwd" => cwd}} when is_binary(cwd) -> cwd
      _ -> nil
    end)
  end

  defp extract_model(records) do
    from_turn =
      Enum.find_value(records, fn
        %{"type" => "turn_context", "payload" => %{"model" => m}} when is_binary(m) -> m
        _ -> nil
      end)

    from_meta =
      Enum.find_value(records, fn
        %{"type" => "session_meta", "payload" => %{"model" => m}} when is_binary(m) -> m
        _ -> nil
      end)

    from_turn || from_meta
  end

  # Requested reasoning effort: the LAST turn_context wins (the operator can
  # change effort mid-session; the latest setting governs the newest tokens).
  defp extract_effort(records) do
    Enum.reduce(records, nil, fn
      %{"type" => "turn_context", "payload" => %{"effort" => e}}, _acc when is_binary(e) -> e
      _, acc -> acc
    end)
  end

  defp extract_final_token_count(records) do
    Enum.reduce(records, nil, fn
      %{"type" => "event_msg", "payload" => %{"type" => "token_count", "info" => info}}, _ ->
        usage = get_in(info, ["total_token_usage"]) || %{}

        %{
          input_tokens: int(usage["input_tokens"]),
          cached_input_tokens: int(usage["cached_input_tokens"]),
          output_tokens: int(usage["output_tokens"]),
          reasoning_tokens: int(usage["reasoning_output_tokens"])
        }

      _, acc ->
        acc
    end)
  end

  defp int(nil), do: 0
  defp int(n) when is_integer(n), do: n
  defp int(_), do: 0
end
