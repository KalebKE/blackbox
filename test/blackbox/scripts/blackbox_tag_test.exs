defmodule Blackbox.Scripts.BlackboxTagTest do
  @moduledoc """
  Exercises the shipped `priv/scripts/blackbox-tag` POSIX shell script via
  System.cmd with BLACKBOX_DIR pointed at a per-test tmp dir. The script is a
  file-drop tagger; the SessionTags scanner ingests what it writes.
  """
  use ExUnit.Case, async: true

  alias Blackbox.Ingest.SessionTags
  alias Blackbox.Store

  @script Path.join(:code.priv_dir(:blackbox), "scripts/blackbox-tag")

  setup do
    dir = Path.join(System.tmp_dir!(), "bb_tag_script_#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf(dir) end)
    {:ok, dir: dir}
  end

  defp run(dir, args) do
    System.cmd(@script, args, env: [{"BLACKBOX_DIR", dir}], stderr_to_stdout: true)
  end

  test "writes a valid JSONL line the scanner can ingest", %{dir: dir} do
    {_out, status} = run(dir, ["--source", "claude", "--session", "sess-1", "billfold", "spike"])
    assert status == 0

    jsonl = Path.join(dir, "session-tags.jsonl")
    assert File.exists?(jsonl)

    [line] = File.read!(jsonl) |> String.split("\n", trim: true)
    decoded = Jason.decode!(line)
    assert decoded["source"] == "claude"
    assert decoded["session_id"] == "sess-1"
    assert decoded["tags"] == ["billfold", "spike"]
    assert is_binary(decoded["ts"])

    # And the scanner ingests it end-to-end.
    store = Path.join(dir, "store.db")

    SessionTags.scan(store_path: store, path: jsonl, full: true)

    Store.with_conn(store, fn conn ->
      assert Store.get_session_tags(conn, "claude", "sess-1") == ["billfold", "spike"]
    end)
  end

  test "appends across invocations", %{dir: dir} do
    {_o1, 0} = run(dir, ["--source", "claude", "--session", "s1", "a"])
    {_o2, 0} = run(dir, ["--source", "codex", "--session", "s2", "b"])

    lines = Path.join(dir, "session-tags.jsonl") |> File.read!() |> String.split("\n", trim: true)
    assert length(lines) == 2
  end

  test "rejects tags with invalid characters", %{dir: dir} do
    {out, status} = run(dir, ["--source", "claude", "--session", "s1", "bad tag!"])
    assert status == 1
    assert out =~ "invalid tag"
    refute File.exists?(Path.join(dir, "session-tags.jsonl"))
  end

  test "requires source, session, and at least one tag", %{dir: dir} do
    {_o1, s1} = run(dir, ["--source", "claude", "--session", "s1"])
    assert s1 == 1

    {_o2, s2} = run(dir, ["--session", "s1", "tag"])
    assert s2 == 1

    {_o3, s3} = run(dir, ["--source", "claude", "tag"])
    assert s3 == 1
  end
end
