defmodule Blackbox.Ingest.Behavior do
  @moduledoc """
  Session-level tool-sequence signals: edits-without-prior-read.

  This is the one behavioral signal computable for BOTH harnesses from raw
  session files — a fact about the tool-call sequence, not a vocabulary guess.
  The read-window semantics are ported from `Crew.TranscriptMetrics` (adopted
  from anthropics/claude-code#42796): an edit to a file whose path is not among
  the last #{20} read paths counts as an edit-without-prior-read.

    * **claude** — exact port: `tool_use` blocks; `Read` pushes
      `input.file_path` into the window; `Edit`/`Write`/`MultiEdit`/
      `NotebookEdit` are edits.
    * **codex** — approximation (noted per the coverage matrix): edits are the
      `*** Update/Add/Delete File:` targets inside `apply_patch` arguments; a
      file counts as "read" when its path appears as a substring in any of the
      last #{20} prior function_call argument strings. Codex has no dedicated
      read tool, so mentions stand in for reads.

  Session files are one-file-per-session, so the pass re-parses the WHOLE file
  whenever its size changed (correct across incremental-scan chunk boundaries;
  no windowed state needs persisting) and upserts one `session_behavior` row
  per `(source, session_id, model)`. The size guard lives in `ingest_offsets`
  under its own `"behavior:" <> path` cursor namespace, independent of the
  byte-offset usage cursors.
  """

  alias Blackbox.Store

  require Logger

  @read_window 20
  @claude_edit_tools ~w(edit write multiedit notebookedit)

  @doc """
  Compute + upsert behavior signals for one session file. Returns `{:ok, row}`,
  `:skip` (size unchanged or unparseable/attributable), preserving the scan
  loop's tolerance for malformed files.
  """
  @spec run(Blackbox.Sqlite.conn(), :claude | :codex, String.t()) :: {:ok, map()} | :skip
  def run(conn, harness, path) when harness in [:claude, :codex] do
    source = Atom.to_string(harness)

    with {:ok, %File.Stat{size: size}} <- File.stat(path),
         false <- Store.get_offset(conn, source, "behavior:" <> path) == to_string(size),
         {:ok, signals} <- parse(harness, path) do
      row = Map.merge(signals, %{source: source, file: path})
      Store.upsert_session_behavior(conn, row)
      Store.put_offset(conn, source, "behavior:" <> path, size)
      {:ok, row}
    else
      true -> :skip
      _ -> :skip
    end
  end

  defp parse(harness, path) do
    lines =
      path
      |> File.stream!([], :line)
      |> Stream.map(&decode_line/1)
      |> Stream.reject(&is_nil/1)
      |> Enum.to_list()

    signals =
      case harness do
        :claude -> claude_signals(lines)
        :codex -> codex_signals(lines)
      end

    # A row is only useful if it can join per-model discipline views.
    if is_binary(signals.session_id) and is_binary(signals.model),
      do: {:ok, signals},
      else: :skip
  rescue
    e ->
      Logger.debug("Behavior: parse failed for #{path}: #{inspect(e)}")
      :skip
  end

  defp decode_line(line) do
    case Jason.decode(String.trim(line)) do
      {:ok, map} when is_map(map) -> map
      _ -> nil
    end
  end

  # -------------------------------------------------------------------
  # Claude transcripts (tool_use blocks in assistant messages)
  # -------------------------------------------------------------------

  defp claude_signals(lines) do
    init = %{
      session_id: nil,
      model: nil,
      last_ts: nil,
      turns: 0,
      tool_calls: 0,
      edits_total: 0,
      edits_wo_read: 0,
      recent_reads: []
    }

    lines
    |> Enum.reduce(init, fn
      %{"type" => "assistant", "message" => msg} = obj, acc when is_map(msg) ->
        acc = %{
          acc
          | session_id: acc.session_id || obj["sessionId"] || obj["session_id"],
            model: acc.model || msg["model"],
            last_ts: max_ts(acc.last_ts, obj["timestamp"]),
            turns: acc.turns + 1
        }

        msg["content"]
        |> List.wrap()
        |> Enum.reduce(acc, &apply_claude_block/2)

      _, acc ->
        acc
    end)
    |> Map.drop([:recent_reads])
  end

  defp apply_claude_block(%{"type" => "tool_use"} = block, acc) do
    acc = %{acc | tool_calls: acc.tool_calls + 1}
    name = String.downcase(block["name"] || "")
    path = claude_path(block["input"])

    cond do
      is_nil(path) ->
        acc

      name == "read" ->
        %{acc | recent_reads: push_window(acc.recent_reads, path)}

      name in @claude_edit_tools ->
        wo_read = if path in acc.recent_reads, do: 0, else: 1
        %{acc | edits_total: acc.edits_total + 1, edits_wo_read: acc.edits_wo_read + wo_read}

      true ->
        acc
    end
  end

  defp apply_claude_block(_block, acc), do: acc

  defp claude_path(input) when is_map(input) do
    case input["file_path"] || input["path"] || input["notebook_path"] do
      p when is_binary(p) -> p
      _ -> nil
    end
  end

  defp claude_path(_), do: nil

  # -------------------------------------------------------------------
  # Codex rollouts (function_call response items)
  # -------------------------------------------------------------------

  @patch_target ~r/^\*\*\* (?:Update|Add|Delete) File: (.+)$/m

  defp codex_signals(lines) do
    init = %{
      session_id: nil,
      model: nil,
      last_ts: nil,
      turns: 0,
      tool_calls: 0,
      edits_total: 0,
      edits_wo_read: 0,
      recent_args: []
    }

    lines
    |> Enum.reduce(init, fn record, acc ->
      acc = %{acc | last_ts: max_ts(acc.last_ts, record["timestamp"])}

      case record do
        %{"type" => "session_meta", "payload" => %{"id" => id}} when is_binary(id) ->
          %{acc | session_id: acc.session_id || id}

        %{"type" => "turn_context", "payload" => %{"model" => m}} when is_binary(m) ->
          %{acc | model: acc.model || m}

        %{"type" => "response_item", "payload" => %{"type" => "function_call"} = p} ->
          apply_codex_call(p, acc)

        %{"type" => "response_item", "payload" => %{"type" => "message", "role" => "assistant"}} ->
          %{acc | turns: acc.turns + 1}

        _ ->
          acc
      end
    end)
    |> Map.drop([:recent_args])
  end

  defp apply_codex_call(payload, acc) do
    args = to_string(payload["arguments"] || "")
    acc = %{acc | tool_calls: acc.tool_calls + 1}

    # `arguments` is a JSON-encoded string, so patch text carries literal \n
    # escapes — unescape before scanning for file markers.
    targets =
      Regex.scan(@patch_target, String.replace(args, "\\n", "\n"))
      |> Enum.map(fn [_, p] -> p |> String.trim() |> String.trim_trailing("\"") end)

    acc =
      Enum.reduce(targets, acc, fn path, a ->
        # Check the window BEFORE pushing the patch's own args — a patch always
        # names its target, so it must not count as its own prior read.
        read? = Enum.any?(a.recent_args, &String.contains?(&1, path))
        wo_read = if read?, do: 0, else: 1
        %{a | edits_total: a.edits_total + 1, edits_wo_read: a.edits_wo_read + wo_read}
      end)

    %{acc | recent_args: push_window(acc.recent_args, args)}
  end

  # -------------------------------------------------------------------
  # Shared window helpers
  # -------------------------------------------------------------------

  defp push_window(list, value) do
    updated = list ++ [value]
    if length(updated) > @read_window, do: tl(updated), else: updated
  end

  defp max_ts(nil, ts), do: ts
  defp max_ts(acc, nil), do: acc
  defp max_ts(acc, ts) when is_binary(ts), do: if(ts > acc, do: ts, else: acc)
  defp max_ts(acc, _), do: acc
end
