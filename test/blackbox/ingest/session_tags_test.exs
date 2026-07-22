defmodule Blackbox.Ingest.SessionTagsTest do
  use ExUnit.Case, async: true

  alias Blackbox.Ingest.SessionTags
  alias Blackbox.Store

  setup do
    store =
      Path.join(System.tmp_dir!(), "bb_sesstags_store_#{System.unique_integer([:positive])}.db")

    path =
      Path.join(System.tmp_dir!(), "bb_sesstags_#{System.unique_integer([:positive])}.jsonl")

    on_exit(fn ->
      File.rm(path)
      File.rm(store)
      File.rm(store <> "-wal")
      File.rm(store <> "-shm")
    end)

    {:ok, store: store, path: path}
  end

  defp write_lines(path, objs) do
    content = Enum.map_join(objs, "\n", &Jason.encode!/1) <> "\n"
    File.write!(path, content)
  end

  test "ingests registrations into session_tags", %{store: store, path: path} do
    write_lines(path, [
      %{"source" => "claude", "session_id" => "s1", "tags" => ["billfold", "spike"], "ts" => "t"},
      %{"source" => "codex", "session_id" => "s2", "tags" => ["oncall"]}
    ])

    summary = SessionTags.scan(store_path: store, path: path, full: true)
    assert summary.count == 2

    Store.with_conn(store, fn conn ->
      assert Store.get_session_tags(conn, "claude", "s1") == ["billfold", "spike"]
      assert Store.get_session_tags(conn, "codex", "s2") == ["oncall"]
      assert Store.get_session_tags(conn, "claude", "nope") == nil
    end)
  end

  test "later registration for the same session wins", %{store: store, path: path} do
    write_lines(path, [
      %{"source" => "claude", "session_id" => "s1", "tags" => ["old"]},
      %{"source" => "claude", "session_id" => "s1", "tags" => ["new"]}
    ])

    SessionTags.scan(store_path: store, path: path, full: true)

    Store.with_conn(store, fn conn ->
      assert Store.get_session_tags(conn, "claude", "s1") == ["new"]
    end)
  end

  test "incremental offset skips already-consumed lines", %{store: store, path: path} do
    write_lines(path, [%{"source" => "claude", "session_id" => "s1", "tags" => ["a"]}])
    assert SessionTags.scan(store_path: store, path: path).count == 1
    assert SessionTags.scan(store_path: store, path: path).count == 0

    File.write!(
      path,
      Jason.encode!(%{"source" => "claude", "session_id" => "s2", "tags" => ["b"]}) <> "\n",
      [:append]
    )

    assert SessionTags.scan(store_path: store, path: path).count == 1
  end

  test "malformed lines are skipped", %{store: store, path: path} do
    File.write!(path, "not json\n" <> Jason.encode!(%{"source" => "x"}) <> "\n")
    assert SessionTags.scan(store_path: store, path: path, full: true).count == 0
  end

  test "missing file is a clean no-op", %{store: store} do
    assert SessionTags.scan(store_path: store, path: "/nonexistent/session-tags.jsonl").count == 0
  end
end
