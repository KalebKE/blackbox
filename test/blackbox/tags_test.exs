defmodule Blackbox.TagsTest do
  use ExUnit.Case, async: false

  alias Blackbox.Tags

  setup do
    # Isolate the rules file + cache per test.
    dir = Path.join(System.tmp_dir!(), "bb_tags_#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    rules_path = Path.join(dir, "rules.yaml")
    prev = Application.get_env(:blackbox, :rules_path)
    Application.put_env(:blackbox, :rules_path, rules_path)

    on_exit(fn ->
      if prev,
        do: Application.put_env(:blackbox, :rules_path, prev),
        else: Application.delete_env(:blackbox, :rules_path)

      Tags.clear_cache()
      File.rm_rf(dir)
    end)

    {:ok, rules_path: rules_path}
  end

  describe "shipped defaults (no rules file)" do
    test "crew worktree cwd → skeleton-crew" do
      cwd = Path.expand("~/.skeleton-crew/worktrees/billfold/bf1-auto-implementing")
      assert Tags.resolve(%{source: "claude", cwd: cwd}) == ["skeleton-crew"]
    end

    test "oversight dir → oversight" do
      cwd = Path.expand("~/.skeleton-crew/agents/foo")
      assert Tags.resolve(%{source: "claude", cwd: cwd}) == ["oversight"]
    end

    test "anything else → interactive" do
      assert Tags.resolve(%{source: "claude", cwd: "/Users/kaleb/Projects/tracqi-web"}) ==
               ["interactive"]
    end

    test "nil cwd → interactive" do
      assert Tags.resolve(%{source: "claude", cwd: nil}) == ["interactive"]
    end
  end

  describe "session tags precedence" do
    test "explicit session tags beat rules and defaults", %{rules_path: rules_path} do
      File.write!(rules_path, """
      - match: {cwd_glob: "*"}
        tags: [would-be-rule]
      """)

      cwd = Path.expand("~/.skeleton-crew/worktrees/billfold/bf1-auto-implementing")

      assert Tags.resolve(%{source: "claude", cwd: cwd}, ["mine", "custom"]) ==
               ["mine", "custom"]
    end

    test "empty session tags fall through to rules/defaults" do
      assert Tags.resolve(%{source: "claude", cwd: "/x"}, []) == ["interactive"]
      assert Tags.resolve(%{source: "claude", cwd: "/x"}, nil) == ["interactive"]
    end
  end

  describe "rules file" do
    test "first matching rule wins", %{rules_path: rules_path} do
      File.write!(rules_path, """
      - match: {cwd_glob: "*/.skeleton-crew/worktrees/*"}
        tags: [skeleton-crew]
      - match: {model: "gemini-*"}
        tags: [lmstudio]
      - match: {source: codex, project: billFold}
        tags: [interactive, billfold]
      """)

      # glob on cwd
      assert Tags.resolve(%{
               source: "claude",
               cwd: "/home/x/.skeleton-crew/worktrees/r/wi-auto-node"
             }) == ["skeleton-crew"]

      # glob on model
      assert Tags.resolve(%{source: "litellm", model: "gemini-2.5-pro", cwd: "/x"}) ==
               ["lmstudio"]

      # AND across source + project
      assert Tags.resolve(%{source: "codex", project: "billFold", cwd: "/x"}) ==
               ["interactive", "billfold"]

      # no rule matches → default
      assert Tags.resolve(%{source: "claude", cwd: "/some/other/dir"}) == ["interactive"]
    end

    test "AND semantics: all match keys must match", %{rules_path: rules_path} do
      File.write!(rules_path, """
      - match: {source: codex, project: billFold}
        tags: [both]
      """)

      # source matches but project does not → no match → default
      assert Tags.resolve(%{source: "codex", project: "other", cwd: "/x"}) == ["interactive"]
    end

    test "invalid rules file falls back to defaults", %{rules_path: rules_path} do
      File.write!(rules_path, "this: is: not: a: valid: list\n\t- broken")
      assert Tags.resolve(%{source: "claude", cwd: "/x"}) == ["interactive"]
    end

    test "rules are re-read when the file mtime changes", %{rules_path: rules_path} do
      File.write!(rules_path, """
      - match: {source: claude}
        tags: [first]
      """)

      assert Tags.resolve(%{source: "claude", cwd: "/x"}) == ["first"]

      # ensure a distinct mtime
      future = System.os_time(:second) + 5

      File.write!(rules_path, """
      - match: {source: claude}
        tags: [second]
      """)

      File.touch!(rules_path, future)
      assert Tags.resolve(%{source: "claude", cwd: "/x"}) == ["second"]
    end
  end
end
