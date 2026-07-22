defmodule Blackbox.Ingest.SkeletonCrew do
  @moduledoc """
  Ingest skeleton-crew deliverables into `work_units`.

  Reads `events.db` strictly read-only via `Blackbox.DB`. Every WI that reached
  `terminal_reached` at `node_id='merged'` becomes a `work_unit`
  (`source='skeleton-crew'`, `ref=work_item_id`, `project=repo_id`,
  `delivered_at`, `title` from the most recent `node_entered` ctx).

  Points are resolved by `Blackbox.Points` over three inputs, in precedence
  order:

    1. explicit — `ctx.issue_body` markdown markers
    2. label    — `ctx.effort`
    3. estimated — diff stats from `session_started` events'
       `workspace_provenance.diff_summary` (`files_changed`, `insertions`,
       `deletions`); the MAX observed across the WI's sessions is the delivered
       diff.

  A merged WI with no resolvable points (no marker, no effort label, empty diff)
  is NOT written as a work_unit — its tokens stay as fleet overhead (plan 3c).

  Resumable: the cursor is the highest `terminal_reached` event id processed
  (`ingest_offsets` source `"skeleton-crew"`, cursor_key `"last_event_id"`).
  """

  @behaviour Blackbox.Ingest.Scanner

  alias Blackbox.Ingest.Scanner
  alias Blackbox.{DB, Points, Sqlite, Store}

  require Logger

  @source "skeleton-crew"

  @impl true
  def source, do: @source

  @impl true
  def scan(opts \\ []) do
    store_path = opts[:store_path] || Store.path()
    full? = Keyword.get(opts, :full, false)

    cursor = if full?, do: 0, else: read_cursor(store_path)

    case DB.with_conn(fn conn -> collect(conn, cursor) end) do
      {:ok, rows} ->
        write(store_path, rows)

      {:error, reason} ->
        Logger.debug("SkeletonCrew ingest: events.db unavailable: #{inspect(reason)}")
        Store.with_conn(store_path, fn conn -> Scanner.stamp_scan(conn, @source) end)
        %{source: @source, count: 0, methods: %{explicit: 0, label: 0, estimated: 0, none: 0}}
    end
  end

  # --- read side (events.db, read-only) ---

  defp collect(conn, cursor) do
    merged =
      Sqlite.query!(
        conn,
        """
        SELECT id, work_item_id, repo_id, created_at
        FROM work_item_events
        WHERE event_type='terminal_reached' AND node_id='merged' AND id > ?
        ORDER BY id
        """,
        [cursor]
      )

    max_id =
      merged
      |> Enum.map(fn [id | _] -> id end)
      |> Enum.max(fn -> cursor end)

    rows =
      Enum.map(merged, fn [_id, wi, repo, delivered_at] ->
        {body, effort, title} = fetch_issue_ctx(conn, wi)
        diff = fetch_diff(conn, wi)

        %{
          ref: wi,
          project: repo,
          delivered_at: delivered_at,
          title: title,
          body: body,
          effort: effort,
          diff: diff
        }
      end)

    %{rows: rows, max_id: max_id}
  end

  defp fetch_issue_ctx(conn, wi) do
    case Sqlite.query!(
           conn,
           """
           SELECT json_extract(payload_json,'$.ctx.issue_body'),
                  json_extract(payload_json,'$.ctx.effort'),
                  json_extract(payload_json,'$.ctx.issue_title')
           FROM work_item_events
           WHERE work_item_id=? AND event_type='node_entered'
             AND json_extract(payload_json,'$.ctx.issue_body') IS NOT NULL
           ORDER BY id DESC LIMIT 1
           """,
           [wi]
         ) do
      [[body, effort, title]] -> {body, effort, title}
      _ -> {nil, nil, nil}
    end
  end

  defp fetch_diff(conn, wi) do
    case Sqlite.query!(
           conn,
           """
           SELECT
             MAX(json_extract(payload_json,'$.workspace_provenance.diff_summary.files_changed')),
             MAX(json_extract(payload_json,'$.workspace_provenance.diff_summary.insertions')),
             MAX(json_extract(payload_json,'$.workspace_provenance.diff_summary.deletions'))
           FROM work_item_events
           WHERE work_item_id=? AND event_type='session_started'
           """,
           [wi]
         ) do
      [[f, i, d]] when not (is_nil(f) and is_nil(i) and is_nil(d)) ->
        %{files_changed: int(f), insertions: int(i), deletions: int(d)}

      _ ->
        nil
    end
  end

  # --- write side (blackbox store) ---

  defp write(store_path, %{rows: rows, max_id: max_id}) do
    Store.with_conn(store_path, fn conn ->
      methods =
        Enum.reduce(rows, %{explicit: 0, label: 0, estimated: 0, none: 0}, fn u, acc ->
          case Points.resolve(%{body: u.body, label: u.effort, diff: u.diff}) do
            {points, method} ->
              Store.upsert_work_unit(conn, %{
                source: @source,
                project: u.project,
                ref: u.ref,
                title: u.title,
                points: points * 1.0,
                points_method: Atom.to_string(method),
                delivered_at: u.delivered_at,
                diff_stats_json: u.diff && Jason.encode!(u.diff),
                tags: [@source]
              })

              Map.update!(acc, method, &(&1 + 1))

            nil ->
              Map.update!(acc, :none, &(&1 + 1))
          end
        end)

      if rows != [], do: Store.put_offset(conn, @source, "last_event_id", max_id)
      Scanner.stamp_scan(conn, @source)

      written = methods.explicit + methods.label + methods.estimated

      %{source: @source, count: written, methods: methods}
    end)
  end

  defp read_cursor(store_path) do
    Store.with_conn(store_path, fn conn ->
      case Store.get_offset(conn, @source, "last_event_id") do
        nil -> 0
        v -> String.to_integer(v)
      end
    end)
  end

  defp int(nil), do: 0
  defp int(n) when is_integer(n), do: n
  defp int(n) when is_float(n), do: trunc(n)

  defp int(n) when is_binary(n) do
    case Integer.parse(n) do
      {i, _} -> i
      _ -> 0
    end
  end
end
