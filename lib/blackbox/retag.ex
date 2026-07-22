defmodule Blackbox.Retag do
  @moduledoc """
  Re-derive the tag tables from immutable raw facts + the current vocabulary
  (session_tags + rules file). Vocabulary changes are cheap: the raw
  `usage_events` / `work_units` are never touched.

  Per event:

    * a `session_tags` match for `(source, session_id)` → replace tags with it;
    * else if `cwd` is present → re-resolve via `Blackbox.Tags` (rules/defaults),
      replacing the event's tags;
    * else (NULL `cwd`, pre-v2 rows, no session match) → **keep** the existing
      migration-derived tags, since there is no `cwd` fact to re-derive from.

  Work-unit tags are rebuilt from `source` (the shipped default, matching both
  the v2 migration and the ingest path). Explicit work-unit tags supplied via
  `POST /api/v1/work` are not re-derivable facts, so a retag resets them to the
  source default — re-post to restore custom work-unit tags.
  """

  alias Blackbox.{Sqlite, Store, Tags}

  @doc "Run a full retag against the store (defaults to the configured path)."
  @spec run(String.t()) :: map()
  def run(store_path \\ Store.path()) do
    Store.with_conn(store_path, fn conn ->
      events = retag_events(conn)
      wus = retag_work_units(conn)
      Map.merge(events, %{work_units_retagged: wus})
    end)
  end

  defp retag_events(conn) do
    rows =
      Sqlite.query!(
        conn,
        "SELECT id, source, session_id, cwd, model, project FROM usage_events"
      )

    Enum.reduce(rows, %{events_reresolved: 0, events_kept: 0}, fn [
                                                                    id,
                                                                    source,
                                                                    sid,
                                                                    cwd,
                                                                    model,
                                                                    project
                                                                  ],
                                                                  acc ->
      session_tags = Store.get_session_tags(conn, source, sid)

      cond do
        is_list(session_tags) and session_tags != [] ->
          replace_event_tags(conn, id, session_tags)
          %{acc | events_reresolved: acc.events_reresolved + 1}

        is_nil(cwd) ->
          # No cwd fact to re-derive from → preserve migration tags.
          %{acc | events_kept: acc.events_kept + 1}

        true ->
          tags =
            Tags.resolve(%{
              source: source,
              session_id: sid,
              cwd: cwd,
              model: model,
              project: project
            })

          replace_event_tags(conn, id, tags)
          %{acc | events_reresolved: acc.events_reresolved + 1}
      end
    end)
  end

  defp replace_event_tags(conn, id, tags) do
    Sqlite.exec!(conn, "DELETE FROM usage_event_tags WHERE event_id = ?", [id])
    Store.insert_event_tags(conn, id, tags)
  end

  defp retag_work_units(conn) do
    Sqlite.exec!(conn, "DELETE FROM work_unit_tags")

    rows = Sqlite.query!(conn, "SELECT id, source FROM work_units WHERE source IS NOT NULL")

    Enum.each(rows, fn [id, source] ->
      Sqlite.exec!(
        conn,
        "INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag) VALUES (?,?)",
        [id, source]
      )
    end)

    length(rows)
  end
end
