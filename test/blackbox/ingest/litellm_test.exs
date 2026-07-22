defmodule Blackbox.Ingest.LitellmTest do
  use ExUnit.Case, async: false

  alias Blackbox.Ingest.Litellm
  alias Blackbox.{Sqlite, Store}

  @moduletag :tmp_dir

  setup %{tmp_dir: tmp} do
    store = Path.join(tmp, "store.db")
    log = Path.join(tmp, "blackbox-usage.jsonl")
    Store.with_conn(store, fn _conn -> :ok end)
    Blackbox.Tags.clear_cache()
    on_exit(fn -> Blackbox.Tags.clear_cache() end)
    %{store: store, log: log}
  end

  defp line(call_id, over \\ %{}) do
    %{
      "ts" => "2026-07-22T14:40:30.210903+00:00",
      "model" => "gemini-2.5-flash",
      "litellm_call_id" => call_id,
      "cost_usd" => 4.3e-06,
      "input_tokens" => 6,
      "output_tokens" => 1,
      "cache_read_tokens" => 0
    }
    |> Map.merge(over)
    |> Jason.encode!()
  end

  test "ingests spend-log lines as litellm usage events with source-default tag",
       %{store: store, log: log} do
    File.write!(log, line("call-1") <> "\n" <> "not json\n" <> line("call-2") <> "\n")

    assert %{source: "litellm", count: 2} = Litellm.scan(path: log, store_path: store)

    Store.with_conn(store, fn conn ->
      rows =
        Sqlite.query!(
          conn,
          "SELECT source, model, input_tokens, output_tokens, cost_usd_reported FROM usage_events ORDER BY id"
        )

      assert [["litellm", "gemini-2.5-flash", 6, 1, cost], _] = rows
      assert_in_delta cost, 4.3e-06, 1.0e-9

      tags = Sqlite.query!(conn, "SELECT DISTINCT tag FROM usage_event_tags")
      assert tags == [["litellm"]]
    end)
  end

  test "offset-tracked: rescan picks up only appended lines; duplicate call ids ignored",
       %{store: store, log: log} do
    File.write!(log, line("call-1") <> "\n")
    assert %{count: 1} = Litellm.scan(path: log, store_path: store)
    assert %{count: 0} = Litellm.scan(path: log, store_path: store)

    File.write!(log, line("call-1") <> "\n" <> line("call-3") <> "\n", [:append])
    assert %{count: 1} = Litellm.scan(path: log, store_path: store)

    Store.with_conn(store, fn conn ->
      assert Sqlite.scalar!(conn, "SELECT COUNT(*) FROM usage_events") == 2
    end)
  end

  test "missing log file is a zero-count scan, not an error", %{store: store, log: log} do
    assert %{source: "litellm", count: 0} = Litellm.scan(path: log, store_path: store)
  end

  test "rules file overrides the source-default tag", %{store: store, log: log, tmp_dir: tmp} do
    rules = Path.join(tmp, "rules.yaml")

    File.write!(rules, """
    - match: {model: "gemini-*"}
      tags: [lmstudio]
    """)

    prev = Application.get_env(:blackbox, :rules_path)
    Application.put_env(:blackbox, :rules_path, rules)
    Blackbox.Tags.clear_cache()

    on_exit(fn ->
      if prev,
        do: Application.put_env(:blackbox, :rules_path, prev),
        else: Application.delete_env(:blackbox, :rules_path)
    end)

    File.write!(log, line("call-9") <> "\n")
    assert %{count: 1} = Litellm.scan(path: log, store_path: store)

    Store.with_conn(store, fn conn ->
      assert Sqlite.query!(conn, "SELECT DISTINCT tag FROM usage_event_tags") == [["lmstudio"]]
    end)
  end
end
