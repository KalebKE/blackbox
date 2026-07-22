defmodule Blackbox.Ingest.ClaudeTranscriptsTest do
  use ExUnit.Case, async: true

  alias Blackbox.Ingest.ClaudeTranscripts
  alias Blackbox.{Sqlite, Store}

  setup do
    store =
      Path.join(System.tmp_dir!(), "bb_claude_store_#{System.unique_integer([:positive])}.db")

    root =
      Path.join(System.tmp_dir!(), "bb_claude_root_#{System.unique_integer([:positive])}")

    File.mkdir_p!(Path.join(root, "projects/some-project"))

    on_exit(fn ->
      File.rm_rf(root)
      File.rm(store)
      File.rm(store <> "-wal")
      File.rm(store <> "-shm")
    end)

    {:ok, store: store, root: root}
  end

  defp write_jsonl(root, rel, lines) do
    path = Path.join([root, "projects", rel])
    File.mkdir_p!(Path.dirname(path))
    content = Enum.map_join(lines, "\n", &Jason.encode!/1) <> "\n"
    File.write!(path, content)
    path
  end

  defp assistant_msg(cwd, msg_id, req_id, model, usage) do
    %{
      "type" => "assistant",
      "cwd" => cwd,
      "requestId" => req_id,
      "timestamp" => "2026-07-01T12:00:00.000Z",
      "sessionId" => "sess-1",
      "message" => %{"id" => msg_id, "model" => model, "usage" => usage}
    }
  end

  test "ingests billable assistant messages with pipeline lane attribution", %{
    store: store,
    root: root
  } do
    cwd = Path.expand("~/.skeleton-crew/worktrees/billfold/bf1v2-auto-implementing")

    write_jsonl(root, "some-project/t.jsonl", [
      assistant_msg(cwd, "m1", "r1", "claude-opus-4-8", %{
        "input_tokens" => 100,
        "cache_read_input_tokens" => 20,
        "cache_creation_input_tokens" => 5,
        "output_tokens" => 50
      }),
      # non-assistant line ignored
      %{"type" => "user", "message" => %{"content" => "hi"}}
    ])

    summary = ClaudeTranscripts.scan(store_path: store, root: root, full: true)
    assert summary.source == "claude"
    assert summary.count == 1

    Store.with_conn(store, fn conn ->
      [[source, lane, work_ref, project, model, inp, out, cr, cw]] =
        Sqlite.query!(
          conn,
          "SELECT source, lane, work_ref, project, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM usage_events"
        )

      assert source == "skeleton-crew"
      assert lane == "pipeline"
      assert work_ref == "bf1v2-auto"
      assert project == "billfold"
      assert model == "claude-opus-4-8"
      assert {inp, out, cr, cw} == {100, 50, 20, 5}
    end)
  end

  test "interactive cwd → interactive lane, claude source, basename project", %{
    store: store,
    root: root
  } do
    write_jsonl(root, "p/t.jsonl", [
      assistant_msg("/Users/kaleb/Projects/tracqi-web", "m9", "r9", "claude-sonnet-4-6", %{
        "input_tokens" => 10,
        "output_tokens" => 5
      })
    ])

    ClaudeTranscripts.scan(store_path: store, root: root, full: true)

    Store.with_conn(store, fn conn ->
      [[source, lane, project]] =
        Sqlite.query!(conn, "SELECT source, lane, project FROM usage_events")

      assert source == "claude"
      assert lane == "interactive"
      assert project == "tracqi-web"
    end)
  end

  test "incremental offset: rescan only reads appended bytes and dedups", %{
    store: store,
    root: root
  } do
    cwd = "/Users/kaleb/Projects/foo"

    path =
      write_jsonl(root, "p/t.jsonl", [
        assistant_msg(cwd, "m1", "r1", "claude-opus-4-8", %{
          "input_tokens" => 1,
          "output_tokens" => 1
        })
      ])

    assert ClaudeTranscripts.scan(store_path: store, root: root).count == 1

    # Rescan with no new bytes → nothing.
    assert ClaudeTranscripts.scan(store_path: store, root: root).count == 0

    # Append a new message → only the new one is ingested.
    File.write!(
      path,
      Jason.encode!(
        assistant_msg(cwd, "m2", "r2", "claude-opus-4-8", %{
          "input_tokens" => 2,
          "output_tokens" => 2
        })
      ) <> "\n",
      [:append]
    )

    assert ClaudeTranscripts.scan(store_path: store, root: root).count == 1

    Store.with_conn(store, fn conn ->
      assert Store.count_usage_events(conn) == 2
      assert Store.get_offset(conn, "claude", "last_scan_at") != nil
    end)
  end

  test "skips synthetic/blank models", %{store: store, root: root} do
    write_jsonl(root, "p/t.jsonl", [
      assistant_msg("/x", "m1", "r1", "<synthetic>", %{"input_tokens" => 5, "output_tokens" => 5})
    ])

    assert ClaudeTranscripts.scan(store_path: store, root: root, full: true).count == 0
  end

  test "events are tagged at ingest (default lane→tag + cwd stored)", %{store: store, root: root} do
    cwd = Path.expand("~/.skeleton-crew/worktrees/billfold/bf1v2-auto-implementing")

    write_jsonl(root, "p/t.jsonl", [
      assistant_msg(cwd, "m1", "r1", "claude-opus-4-8", %{
        "input_tokens" => 10,
        "output_tokens" => 5
      })
    ])

    ClaudeTranscripts.scan(store_path: store, root: root, full: true)

    Store.with_conn(store, fn conn ->
      [[stored_cwd]] = Sqlite.query!(conn, "SELECT cwd FROM usage_events")
      assert stored_cwd == cwd

      tags = Sqlite.query!(conn, "SELECT tag FROM usage_event_tags") |> List.flatten()
      assert tags == ["skeleton-crew"]
    end)
  end

  test "captures thinking chars/turns from thinking content blocks", %{store: store, root: root} do
    thinking_text = String.duplicate("думать", 20)

    with_thinking =
      assistant_msg("/Users/kaleb/Projects/foo", "m1", "r1", "claude-opus-4-8", %{
        "input_tokens" => 10,
        "output_tokens" => 5
      })
      |> put_in(["message", "content"], [
        %{"type" => "thinking", "thinking" => thinking_text},
        %{"type" => "text", "text" => "the answer"}
      ])

    without_thinking =
      assistant_msg("/Users/kaleb/Projects/foo", "m2", "r2", "claude-opus-4-8", %{
        "input_tokens" => 10,
        "output_tokens" => 5
      })
      |> put_in(["message", "content"], [%{"type" => "text", "text" => "plain"}])

    write_jsonl(root, "p/t.jsonl", [with_thinking, without_thinking])

    assert ClaudeTranscripts.scan(store_path: store, root: root, full: true).count == 2

    Store.with_conn(store, fn conn ->
      rows =
        Sqlite.query!(
          conn,
          "SELECT thinking_chars, thinking_turns FROM usage_events ORDER BY dedup_key"
        )

      assert rows == [[String.length(thinking_text), 1], [0, 0]]
    end)
  end

  test "full rescan restamps thinking columns on existing rows (backfill path)", %{
    store: store,
    root: root
  } do
    plain =
      assistant_msg("/Users/kaleb/Projects/foo", "m1", "r1", "claude-opus-4-8", %{
        "input_tokens" => 10,
        "output_tokens" => 5
      })

    path = write_jsonl(root, "p/t.jsonl", [plain])
    assert ClaudeTranscripts.scan(store_path: store, root: root, full: true).count == 1

    # Same message now carries thinking content (simulates history ingested
    # before v3 existed, then a --full rescan of the richer transcript).
    with_thinking =
      put_in(plain, ["message", "content"], [%{"type" => "thinking", "thinking" => "abcde"}])

    File.write!(path, Jason.encode!(with_thinking) <> "\n")

    assert ClaudeTranscripts.scan(store_path: store, root: root, full: true).count == 0

    Store.with_conn(store, fn conn ->
      assert Store.count_usage_events(conn) == 1
      [[tc, tt]] = Sqlite.query!(conn, "SELECT thinking_chars, thinking_turns FROM usage_events")
      assert {tc, tt} == {5, 1}
    end)
  end

  test "registered session tags override cwd-derived defaults", %{store: store, root: root} do
    cwd = Path.expand("~/.skeleton-crew/worktrees/billfold/bf1v2-auto-implementing")

    # For a pipeline event the stored source is "skeleton-crew"; register session
    # tags under that (source, session) so they win over the worktree default.
    Store.with_conn(store, fn conn ->
      Store.upsert_session_tags(conn, "skeleton-crew", "sess-1", ["hotfix", "billfold"], "t")
    end)

    write_jsonl(root, "p/t.jsonl", [
      assistant_msg(cwd, "m1", "r1", "claude-opus-4-8", %{
        "input_tokens" => 10,
        "output_tokens" => 5
      })
    ])

    ClaudeTranscripts.scan(store_path: store, root: root, full: true)

    Store.with_conn(store, fn conn ->
      tags =
        Sqlite.query!(conn, "SELECT tag FROM usage_event_tags ORDER BY tag") |> List.flatten()

      assert tags == ["billfold", "hotfix"]
    end)
  end
end
