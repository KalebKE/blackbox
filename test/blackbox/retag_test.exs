defmodule Blackbox.RetagTest do
  use ExUnit.Case, async: false

  alias Blackbox.{Retag, Sqlite, Store}

  setup do
    path = Path.join(System.tmp_dir!(), "bb_retag_#{System.unique_integer([:positive])}.db")

    rules =
      Path.join(System.tmp_dir!(), "bb_retag_rules_#{System.unique_integer([:positive])}.yaml")

    prev = Application.get_env(:blackbox, :rules_path)
    Application.put_env(:blackbox, :rules_path, rules)

    on_exit(fn ->
      if prev,
        do: Application.put_env(:blackbox, :rules_path, prev),
        else: Application.delete_env(:blackbox, :rules_path)

      Blackbox.Tags.clear_cache()
      File.rm(rules)
      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

    {:ok, path: path, rules: rules}
  end

  defp event_tags(conn) do
    Sqlite.query!(conn, """
    SELECT e.dedup_key, t.tag
    FROM usage_events e LEFT JOIN usage_event_tags t ON t.event_id = e.id
    ORDER BY e.dedup_key, t.tag
    """)
    |> Enum.reduce(%{}, fn [k, tag], acc ->
      Map.update(acc, k, if(tag, do: [tag], else: []), fn ts ->
        if tag, do: ts ++ [tag], else: ts
      end)
    end)
  end

  defp seed(path) do
    Store.with_conn(path, fn conn ->
      Store.insert_usage_events(conn, [
        # has cwd → re-resolvable
        %{
          ts: "2026-07-01T00:00:00Z",
          source: "claude",
          model: "claude-opus-4-8",
          session_id: "s1",
          cwd: "/Users/kaleb/Projects/tracqi-web",
          dedup_key: "has-cwd",
          tags: ["stale-old-tag"]
        },
        # NULL cwd (pre-v2 style) with a migration-style tag → must be preserved
        %{
          ts: "2026-07-01T00:00:00Z",
          source: "claude",
          model: "claude-opus-4-8",
          session_id: "s2",
          cwd: nil,
          dedup_key: "null-cwd",
          tags: ["skeleton-crew"]
        }
      ])

      Store.upsert_work_unit(conn, %{
        source: "skeleton-crew",
        ref: "wi1",
        points: 3.0,
        points_method: "label",
        delivered_at: "2026-07-01T00:00:00Z",
        tags: ["skeleton-crew"]
      })
    end)
  end

  test "re-resolves cwd-bearing events and preserves NULL-cwd migration tags", %{path: path} do
    seed(path)
    Retag.run(path)

    Store.with_conn(path, fn conn ->
      tags = event_tags(conn)
      # cwd is interactive → re-resolved to ["interactive"], stale tag dropped
      assert tags["has-cwd"] == ["interactive"]
      # NULL cwd, no session tags → migration tag kept
      assert tags["null-cwd"] == ["skeleton-crew"]
    end)
  end

  test "session tags override even NULL-cwd rows", %{path: path} do
    seed(path)

    Store.with_conn(path, fn conn ->
      Store.upsert_session_tags(conn, "claude", "s2", ["mine"], "t")
    end)

    Retag.run(path)

    Store.with_conn(path, fn conn ->
      assert event_tags(conn)["null-cwd"] == ["mine"]
    end)
  end

  test "rules changes take effect on retag", %{path: path, rules: rules} do
    seed(path)

    File.write!(rules, """
    - match: {source: claude, project: null}
      tags: [claude-default]
    - match: {cwd_glob: "*/tracqi-web"}
      tags: [web-work]
    """)

    Blackbox.Tags.clear_cache()
    Retag.run(path)

    Store.with_conn(path, fn conn ->
      # project is nil so the first rule (project: null → exact "null") won't match
      # a nil project; the cwd_glob rule matches the has-cwd event.
      assert event_tags(conn)["has-cwd"] == ["web-work"]
    end)
  end

  test "retag is idempotent — running twice yields identical tag tables", %{path: path} do
    seed(path)

    Retag.run(path)

    snapshot1 =
      Store.with_conn(path, fn conn ->
        {event_tags(conn),
         Sqlite.query!(conn, "SELECT work_unit_id, tag FROM work_unit_tags ORDER BY 1, 2")}
      end)

    Retag.run(path)

    snapshot2 =
      Store.with_conn(path, fn conn ->
        {event_tags(conn),
         Sqlite.query!(conn, "SELECT work_unit_id, tag FROM work_unit_tags ORDER BY 1, 2")}
      end)

    assert snapshot1 == snapshot2
  end
end
