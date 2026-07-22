defmodule BlackboxWeb.PushControllerTest do
  use BlackboxWeb.ConnCase, async: false

  alias Blackbox.{Sqlite, Store}

  setup do
    path = Path.join(System.tmp_dir!(), "bb_push_#{System.unique_integer([:positive])}.db")
    prev = Application.get_env(:blackbox, :store_db_path)
    Application.put_env(:blackbox, :store_db_path, path)

    on_exit(fn ->
      if prev,
        do: Application.put_env(:blackbox, :store_db_path, prev),
        else: Application.delete_env(:blackbox, :store_db_path)

      File.rm(path)
      File.rm(path <> "-wal")
      File.rm(path <> "-shm")
    end)

    # Ensure schema exists.
    Store.with_conn(path, fn _ -> :ok end)
    {:ok, path: path}
  end

  describe "POST /api/v1/usage" do
    test "valid event is inserted and tagged inline", %{conn: conn, path: path} do
      body = %{
        "dedup_key" => "push-1",
        "source" => "lmstudio",
        "model" => "gemini-2.5-pro",
        "ts" => "2026-07-01T00:00:00Z",
        "input_tokens" => 100,
        "output_tokens" => 50,
        "cost_usd_reported" => 0.5,
        "tags" => ["lmstudio", "spike"]
      }

      conn = post(conn, ~p"/api/v1/usage", body)
      assert json_response(conn, 200) == %{"status" => "inserted"}

      Store.with_conn(path, fn c ->
        assert Store.count_usage_events(c) == 1

        tags =
          Sqlite.query!(c, "SELECT tag FROM usage_event_tags ORDER BY tag") |> List.flatten()

        assert tags == ["lmstudio", "spike"]
      end)
    end

    test "duplicate dedup_key returns 200 duplicate", %{conn: conn} do
      body = %{"dedup_key" => "dup-1", "source" => "lmstudio", "model" => "gemini-x"}

      assert json_response(post(conn, ~p"/api/v1/usage", body), 200) == %{"status" => "inserted"}
      assert json_response(post(conn, ~p"/api/v1/usage", body), 200) == %{"status" => "duplicate"}
    end

    test "missing dedup_key is 422 with field errors", %{conn: conn} do
      conn = post(conn, ~p"/api/v1/usage", %{"source" => "lmstudio"})
      resp = json_response(conn, 422)
      assert resp["errors"]["dedup_key"] == "is required"
    end

    test "negative tokens are 422", %{conn: conn} do
      body = %{"dedup_key" => "x", "source" => "s", "input_tokens" => -5}
      resp = json_response(post(conn, ~p"/api/v1/usage", body), 422)
      assert resp["errors"]["input_tokens"] =~ "non-negative"
    end

    test "no inline tags → resolved via defaults", %{conn: conn, path: path} do
      body = %{
        "dedup_key" => "push-2",
        "source" => "claude",
        "cwd" => "/Users/kaleb/Projects/tracqi-web"
      }

      assert json_response(post(conn, ~p"/api/v1/usage", body), 200) == %{"status" => "inserted"}

      Store.with_conn(path, fn c ->
        tags = Sqlite.query!(c, "SELECT tag FROM usage_event_tags") |> List.flatten()
        assert tags == ["interactive"]
      end)
    end
  end

  describe "POST /api/v1/work" do
    test "valid work unit upserts with explicit points", %{conn: conn, path: path} do
      body = %{
        "source" => "gastown",
        "ref" => "gt-42",
        "project" => "gastown",
        "title" => "ship it",
        "points" => 3,
        "points_method" => "explicit",
        "delivered_at" => "2026-07-01T00:00:00Z",
        "tags" => ["gastown", "backend"]
      }

      assert json_response(post(conn, ~p"/api/v1/work", body), 200) == %{"status" => "upserted"}

      Store.with_conn(path, fn c ->
        [[points, method]] =
          Sqlite.query!(c, "SELECT points, points_method FROM work_units WHERE ref='gt-42'")

        assert points == 3.0
        assert method == "explicit"

        tags =
          Sqlite.query!(c, "SELECT tag FROM work_unit_tags ORDER BY tag") |> List.flatten()

        assert tags == ["backend", "gastown"]
      end)
    end

    test "points resolved from diff stats when not explicit", %{conn: conn, path: path} do
      body = %{
        "source" => "gastown",
        "ref" => "gt-43",
        "files_changed" => 3,
        "insertions" => 100,
        "deletions" => 20,
        "delivered_at" => "2026-07-01T00:00:00Z"
      }

      assert json_response(post(conn, ~p"/api/v1/work", body), 200) == %{"status" => "upserted"}

      Store.with_conn(path, fn c ->
        [[points, method]] =
          Sqlite.query!(c, "SELECT points, points_method FROM work_units WHERE ref='gt-43'")

        # 3 files → bucket 2; 120 lines → bucket 2 ⇒ estimated 2.0
        assert points == 2.0
        assert method == "estimated"
      end)
    end

    test "missing ref is 422", %{conn: conn} do
      resp = json_response(post(conn, ~p"/api/v1/work", %{"source" => "gastown"}), 422)
      assert resp["errors"]["ref"] == "is required"
    end

    test "invalid points_method is 422", %{conn: conn} do
      body = %{"source" => "g", "ref" => "r", "points" => 1, "points_method" => "bogus"}
      resp = json_response(post(conn, ~p"/api/v1/work", body), 422)
      assert resp["errors"]["points_method"] =~ "explicit"
    end
  end

  describe "POST /api/v1/tags" do
    test "registers session tags", %{conn: conn, path: path} do
      body = %{"source" => "claude", "session_id" => "sess-9", "tags" => ["oncall", "billfold"]}

      assert json_response(post(conn, ~p"/api/v1/tags", body), 200) == %{"status" => "registered"}

      Store.with_conn(path, fn c ->
        assert Store.get_session_tags(c, "claude", "sess-9") == ["oncall", "billfold"]
      end)
    end

    test "missing tags list is 422", %{conn: conn} do
      resp =
        json_response(post(conn, ~p"/api/v1/tags", %{"source" => "c", "session_id" => "s"}), 422)

      assert resp["errors"]["tags"] =~ "non-empty list"
    end
  end
end
