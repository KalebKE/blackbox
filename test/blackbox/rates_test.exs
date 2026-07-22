defmodule Blackbox.RatesTest do
  use ExUnit.Case, async: false

  alias Blackbox.{Rates, Store}

  setup do
    path =
      Path.join(
        System.tmp_dir!(),
        "blackbox_rates_store_#{System.unique_integer([:positive])}.db"
      )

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

    {:ok, path: path}
  end

  defp start_rates!(opts \\ []) do
    name = :"rates_#{System.unique_integer([:positive])}"
    # start under the default name so rates_for/1 (which calls the module name)
    # works — run these serially (async: false).
    {:ok, pid} = Rates.start_link(Keyword.put_new(opts, :name, Blackbox.Rates))
    on_exit(fn -> if Process.alive?(pid), do: GenServer.stop(pid) end)
    _ = name
    pid
  end

  test "family match: claude-opus-4-8 → opus rates" do
    start_rates!()
    r = Rates.rates_for("claude-opus-4-8")
    assert r.input_per_m == 5.0
    assert r.output_per_m == 25.0
    assert r.cache_read_per_m == 0.5
    assert r.cache_write_per_m == 6.25
  end

  test "codex longest-prefix match: gpt-5.3-codex" do
    start_rates!()
    r = Rates.rates_for("gpt-5.3-codex")
    assert r.input_per_m == 1.88
    assert r.output_per_m == 15.0
  end

  test "unknown local model defaults to zero-cost unless overridden" do
    start_rates!()
    r = Rates.rates_for("llama-3-local")

    assert r == %{
             input_per_m: 0.0,
             output_per_m: 0.0,
             cache_read_per_m: 0.0,
             cache_write_per_m: 0.0
           }
  end

  test "config override supplies rates for a local model" do
    prev = Application.get_env(:blackbox, :model_rate_overrides)

    Application.put_env(:blackbox, :model_rate_overrides, %{
      "llama-3-local" => %{
        input_per_m: 0.1,
        output_per_m: 0.2,
        cache_read_per_m: 0.0,
        cache_write_per_m: 0.0
      }
    })

    on_exit(fn ->
      if prev,
        do: Application.put_env(:blackbox, :model_rate_overrides, prev),
        else: Application.delete_env(:blackbox, :model_rate_overrides)
    end)

    start_rates!()
    r = Rates.rates_for("llama-3-local")
    assert r.input_per_m == 0.1
    assert r.output_per_m == 0.2
  end

  test "seeds model_rates from pricing.yaml on boot", %{path: path} do
    start_rates!()

    Store.with_conn(path, fn conn ->
      rates = Store.all_model_rates(conn)
      assert Map.has_key?(rates, "opus")
      assert rates["opus"].source == "pricing.yaml"
      assert rates["opus"].input_per_m == 5.0
      assert rates["opus"].cache_read_per_m == 0.5
    end)
  end

  test "estimate prices token buckets with model rates" do
    start_rates!()
    # opus: input 5/M, output 25/M, cache_read 0.5/M, cache_write 6.25/M
    cost =
      Rates.estimate("claude-opus-4-8", %{
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cache_read_tokens: 1_000_000,
        cache_write_tokens: 1_000_000,
        reasoning_tokens: 0
      })

    assert_in_delta cost, 5.0 + 25.0 + 0.5 + 6.25, 0.0001
  end

  test "cost_from_rates folds reasoning into output rate" do
    r = %{input_per_m: 1.0, output_per_m: 10.0, cache_read_per_m: 0.0, cache_write_per_m: 0.0}
    cost = Rates.cost_from_rates(r, %{output_tokens: 500_000, reasoning_tokens: 500_000})
    assert_in_delta cost, 10.0, 0.0001
  end
end
