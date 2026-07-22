defmodule Blackbox.Push do
  @moduledoc """
  Server-side handlers for the localhost push API (`POST /api/v1/{usage,work,tags}`).

  The universal integration path: lmstudio / gastown / any future pipeline posts
  usage events, work units, and session-tag registrations without blackbox
  knowing its internals. Everything is validated and written to blackbox's own
  canonical store; tags are resolved with the same precedence as ingest (inline
  request tags win, else session_tags, else rules/defaults).

  Return shapes (controllers map these to HTTP status):

    * `{:ok, :inserted | :duplicate | :upserted | :registered}`
    * `{:error, %{field => message}}` — 422 validation errors
  """

  alias Blackbox.{Points, Store, Tags}
  alias Blackbox.Ingest.Scanner

  @token_fields ~w(input_tokens output_tokens cache_read_tokens cache_write_tokens reasoning_tokens)

  # -------------------------------------------------------------------
  # POST /api/v1/usage
  # -------------------------------------------------------------------

  @spec usage(map()) :: {:ok, :inserted | :duplicate} | {:error, map()}
  def usage(params) when is_map(params) do
    errors =
      %{}
      |> require_string(params, "dedup_key")
      |> require_string(params, "source")
      |> validate_tokens(params)

    if errors == %{} do
      Store.with_conn(fn conn ->
        row = build_usage_row(conn, params)

        case Store.insert_usage_events(conn, [row]) do
          1 -> {:ok, :inserted}
          0 -> {:ok, :duplicate}
        end
      end)
    else
      {:error, errors}
    end
  end

  defp build_usage_row(conn, params) do
    source = params["source"]
    session_id = params["session_id"]
    cwd = params["cwd"]

    tags =
      case params["tags"] do
        list when is_list(list) and list != [] ->
          Enum.map(list, &to_string/1)

        _ ->
          st = Store.get_session_tags(conn, source, session_id)

          Tags.resolve(
            %{
              source: source,
              session_id: session_id,
              cwd: cwd,
              model: params["model"],
              project: params["project"]
            },
            st
          )
      end

    %{
      ts: params["ts"] || Scanner.now_iso(),
      source: source,
      lane: nil,
      agent: params["agent"],
      model: params["model"],
      session_id: session_id,
      project: params["project"],
      input_tokens: token(params, "input_tokens"),
      output_tokens: token(params, "output_tokens"),
      cache_read_tokens: token(params, "cache_read_tokens"),
      cache_write_tokens: token(params, "cache_write_tokens"),
      reasoning_tokens: token(params, "reasoning_tokens"),
      cost_usd_reported: number_or_nil(params["cost_usd_reported"]),
      work_ref: params["work_ref"],
      raw_ref: params["raw_ref"] || cwd,
      cwd: cwd,
      dedup_key: params["dedup_key"],
      tags: tags
    }
  end

  # -------------------------------------------------------------------
  # POST /api/v1/work
  # -------------------------------------------------------------------

  @spec work(map()) :: {:ok, :upserted} | {:error, map()}
  def work(params) when is_map(params) do
    errors =
      %{}
      |> require_string(params, "source")
      |> require_string(params, "ref")
      |> validate_points_method(params)

    if errors == %{} do
      {points, method} = resolve_points(params)
      source = params["source"]

      tags =
        case params["tags"] do
          list when is_list(list) and list != [] -> Enum.map(list, &to_string/1)
          _ -> [source]
        end

      Store.with_conn(fn conn ->
        Store.upsert_work_unit(conn, %{
          source: source,
          project: params["project"],
          ref: params["ref"],
          title: params["title"],
          points: points,
          points_method: method,
          started_at: params["started_at"],
          delivered_at: params["delivered_at"] || Scanner.now_iso(),
          diff_stats_json: diff_map(params),
          tags: tags
        })
      end)

      {:ok, :upserted}
    else
      {:error, errors}
    end
  end

  # Explicit points win; else run the resolver over body/label/diff. Nothing
  # resolvable → {nil, nil} (recorded as a 0-SP deliverable).
  defp resolve_points(params) do
    case number_or_nil(params["points"]) do
      n when is_number(n) ->
        {n * 1.0, params["points_method"] || "explicit"}

      nil ->
        case Points.resolve(%{
               body: params["body"],
               label: params["label"],
               diff: diff_stats(params)
             }) do
          {p, m} -> {p, Atom.to_string(m)}
          nil -> {nil, nil}
        end
    end
  end

  defp diff_stats(params) do
    case diff_map(params) do
      nil ->
        nil

      m ->
        %{
          files_changed: int(m["files_changed"]),
          insertions: int(m["insertions"]),
          deletions: int(m["deletions"])
        }
    end
  end

  defp diff_map(params) do
    cond do
      is_map(params["diff_stats"]) -> params["diff_stats"]
      is_map(params["diff"]) -> params["diff"]
      has_diff_fields?(params) -> Map.take(params, ~w(files_changed insertions deletions))
      true -> nil
    end
  end

  defp has_diff_fields?(params) do
    Enum.any?(~w(files_changed insertions deletions), &Map.has_key?(params, &1))
  end

  # -------------------------------------------------------------------
  # POST /api/v1/tags
  # -------------------------------------------------------------------

  @spec tags(map()) :: {:ok, :registered} | {:error, map()}
  def tags(params) when is_map(params) do
    errors =
      %{}
      |> require_string(params, "source")
      |> require_string(params, "session_id")
      |> require_tag_list(params, "tags")

    if errors == %{} do
      Store.with_conn(fn conn ->
        Store.upsert_session_tags(
          conn,
          params["source"],
          params["session_id"],
          Enum.map(params["tags"], &to_string/1),
          params["ts"]
        )
      end)

      {:ok, :registered}
    else
      {:error, errors}
    end
  end

  # -------------------------------------------------------------------
  # Validation helpers
  # -------------------------------------------------------------------

  defp require_string(errors, params, field) do
    case params[field] do
      s when is_binary(s) and s != "" -> errors
      _ -> Map.put(errors, field, "is required")
    end
  end

  defp require_tag_list(errors, params, field) do
    case params[field] do
      list when is_list(list) and list != [] -> errors
      _ -> Map.put(errors, field, "must be a non-empty list")
    end
  end

  defp validate_tokens(errors, params) do
    Enum.reduce(@token_fields, errors, fn field, acc ->
      case Map.get(params, field) do
        nil -> acc
        n when is_integer(n) and n >= 0 -> acc
        _ -> Map.put(acc, field, "must be a non-negative integer")
      end
    end)
  end

  defp validate_points_method(errors, params) do
    case params["points_method"] do
      nil -> errors
      m when m in ~w(explicit label estimated) -> errors
      _ -> Map.put(errors, "points_method", "must be one of explicit|label|estimated")
    end
  end

  # -------------------------------------------------------------------
  # Coercions
  # -------------------------------------------------------------------

  defp token(params, field) do
    case Map.get(params, field) do
      n when is_integer(n) and n >= 0 -> n
      _ -> 0
    end
  end

  defp number_or_nil(n) when is_number(n), do: n
  defp number_or_nil(_), do: nil

  defp int(nil), do: 0
  defp int(n) when is_integer(n), do: n
  defp int(n) when is_float(n), do: trunc(n)
  defp int(_), do: 0
end
