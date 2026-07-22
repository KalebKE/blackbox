defmodule Blackbox.Ingest.BehaviorTest do
  use ExUnit.Case, async: true

  alias Blackbox.Ingest.Behavior
  alias Blackbox.{Sqlite, Store}

  setup do
    store =
      Path.join(System.tmp_dir!(), "bb_behavior_store_#{System.unique_integer([:positive])}.db")

    dir = Path.join(System.tmp_dir!(), "bb_behavior_#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)

    on_exit(fn ->
      File.rm_rf(dir)
      File.rm(store)
      File.rm(store <> "-wal")
      File.rm(store <> "-shm")
    end)

    {:ok, store: store, dir: dir}
  end

  defp claude_assistant(blocks, over \\ %{}) do
    Map.merge(
      %{
        "type" => "assistant",
        "timestamp" => "2026-07-01T12:00:00.000Z",
        "sessionId" => "sess-c",
        "message" => %{"model" => "claude-opus-4-8", "content" => blocks}
      },
      over
    )
  end

  defp tool_use(name, input), do: %{"type" => "tool_use", "name" => name, "input" => input}

  defp write_lines(dir, name, lines) do
    path = Path.join(dir, name)
    File.write!(path, Enum.map_join(lines, "\n", &Jason.encode!/1) <> "\n")
    path
  end

  defp behavior_row(store, source) do
    Store.with_conn(store, fn conn ->
      Sqlite.query!(
        conn,
        "SELECT session_id, model, turns, tool_calls, edits_total, edits_wo_read FROM session_behavior WHERE source = ?",
        [source]
      )
    end)
  end

  test "claude: read-then-edit is fine, cold edit counts", %{store: store, dir: dir} do
    path =
      write_lines(dir, "t.jsonl", [
        claude_assistant([
          tool_use("Read", %{"file_path" => "/a.ex"}),
          tool_use("Edit", %{"file_path" => "/a.ex"})
        ]),
        claude_assistant([tool_use("Write", %{"file_path" => "/b.ex"})])
      ])

    Store.with_conn(store, fn conn ->
      assert {:ok, _} = Behavior.run(conn, :claude, path)
    end)

    assert behavior_row(store, "claude") == [["sess-c", "claude-opus-4-8", 2, 3, 2, 1]]
  end

  test "claude: read window is capped at 20 paths", %{store: store, dir: dir} do
    fillers = for i <- 1..20, do: tool_use("Read", %{"file_path" => "/f#{i}.ex"})

    path =
      write_lines(dir, "t.jsonl", [
        claude_assistant(
          [tool_use("Read", %{"file_path" => "/target.ex"})] ++
            fillers ++
            [tool_use("Edit", %{"file_path" => "/target.ex"})]
        )
      ])

    Store.with_conn(store, fn conn ->
      assert {:ok, _} = Behavior.run(conn, :claude, path)
    end)

    # /target.ex was pushed out of the 20-path window by the fillers.
    assert [[_, _, 1, 22, 1, 1]] = behavior_row(store, "claude")
  end

  test "codex: prior mention counts as read; unmentioned apply_patch counts", %{
    store: store,
    dir: dir
  } do
    patch_known =
      "*** Begin Patch\n*** Update File: lib/known.ex\n@@\n-a\n+b\n*** End Patch"

    patch_cold = "*** Begin Patch\n*** Update File: lib/cold.ex\n@@\n-a\n+b\n*** End Patch"

    path =
      write_lines(dir, "rollout-x.jsonl", [
        %{
          "type" => "session_meta",
          "timestamp" => "2026-07-01T09:00:00.000Z",
          "payload" => %{"id" => "sess-x", "cwd" => "/p"}
        },
        %{"type" => "turn_context", "payload" => %{"model" => "gpt-5.6-terra"}},
        %{
          "type" => "response_item",
          "payload" => %{
            "type" => "function_call",
            "name" => "shell",
            "arguments" => Jason.encode!(%{"command" => ["cat", "lib/known.ex"]})
          }
        },
        %{
          "type" => "response_item",
          "payload" => %{
            "type" => "function_call",
            "name" => "apply_patch",
            "arguments" => Jason.encode!(%{"input" => patch_known})
          }
        },
        %{
          "type" => "response_item",
          "payload" => %{
            "type" => "function_call",
            "name" => "apply_patch",
            "arguments" => Jason.encode!(%{"input" => patch_cold})
          }
        },
        %{
          "type" => "response_item",
          "payload" => %{"type" => "message", "role" => "assistant", "content" => []}
        }
      ])

    Store.with_conn(store, fn conn ->
      assert {:ok, _} = Behavior.run(conn, :codex, path)
    end)

    assert behavior_row(store, "codex") == [["sess-x", "gpt-5.6-terra", 1, 3, 2, 1]]
  end

  test "size guard: unchanged file is skipped, changed file re-parsed", %{
    store: store,
    dir: dir
  } do
    path =
      write_lines(dir, "t.jsonl", [
        claude_assistant([tool_use("Write", %{"file_path" => "/b.ex"})])
      ])

    Store.with_conn(store, fn conn ->
      assert {:ok, _} = Behavior.run(conn, :claude, path)
      assert :skip = Behavior.run(conn, :claude, path)
      assert Store.get_offset(conn, "claude", "behavior:" <> path) != nil
    end)

    File.write!(
      path,
      Jason.encode!(claude_assistant([tool_use("Write", %{"file_path" => "/c.ex"})])) <> "\n",
      [:append]
    )

    Store.with_conn(store, fn conn ->
      assert {:ok, _} = Behavior.run(conn, :claude, path)
    end)

    assert [[_, _, 2, 2, 2, 2]] = behavior_row(store, "claude")
  end
end
