defmodule Blackbox.RTKTest do
  @moduledoc """
  Ported from skeleton-crew's `Crew.CostSyncRtkTest`.

  A failed/slow `rtk cc-economics` must not re-trigger a shell-out on every
  /ledger render — the first failure negative-caches an empty result. Also
  covers `parse_rtk_json/1`.

  async: false — manipulates the global :persistent_term rtk cache + the
  :skip_cost_sync app env.
  """

  use ExUnit.Case, async: false

  alias Blackbox.RTK

  @cache_key {RTK, :rtk_cache}
  @at_key {RTK, :rtk_cached_at}

  setup do
    prev_cache = :persistent_term.get(@cache_key, :none)
    prev_at = :persistent_term.get(@at_key, :none)
    prev_skip = Application.get_env(:blackbox, :skip_cost_sync, :none)

    :persistent_term.erase(@cache_key)
    :persistent_term.erase(@at_key)
    Application.put_env(:blackbox, :skip_cost_sync, true)

    on_exit(fn ->
      restore = fn key, val ->
        if val == :none, do: :persistent_term.erase(key), else: :persistent_term.put(key, val)
      end

      restore.(@cache_key, prev_cache)
      restore.(@at_key, prev_at)

      case prev_skip do
        :none -> Application.delete_env(:blackbox, :skip_cost_sync)
        v -> Application.put_env(:blackbox, :skip_cost_sync, v)
      end
    end)

    :ok
  end

  test "a failed rtk fetch negative-caches an empty result (no re-fetch on next load)" do
    assert {:ok, %{daily: [], totals: totals}} = RTK.fetch_rtk_economics()
    assert totals.total_cost_usd == 0.0
    assert totals.total_input_tokens == 0

    stamped_at = :persistent_term.get(@at_key, 0)
    assert is_integer(stamped_at) and stamped_at > 0

    assert {:ok, %{daily: [], totals: totals2}} = RTK.fetch_rtk_economics()
    assert totals2.total_cost_usd == 0.0
    assert :persistent_term.get(@at_key, 0) == stamped_at
  end

  describe "parse_rtk_json/1" do
    test "rolls daily rows up into totals" do
      json =
        Jason.encode!(%{
          "daily" => [
            %{
              "label" => "2026-07-01",
              "cc_cost" => 12.5,
              "cc_input_tokens" => 1000,
              "cc_output_tokens" => 500,
              "cc_cache_read_tokens" => 2000,
              "cc_cache_create_tokens" => 100,
              "cc_total_tokens" => 3600,
              "rtk_saved_tokens" => 400,
              "weighted_input_cpt" => 0.000003
            }
          ]
        })

      assert {:ok, %{daily: [day], totals: totals}} = RTK.parse_rtk_json(json)
      assert day.date == "2026-07-01"
      assert day.cost_usd == 12.5
      assert day.input_tokens == 1000
      assert day.saved_tokens == 400
      assert totals.total_cost_usd == 12.5
      assert totals.total_input_tokens == 1000
      assert totals.days == 1
    end

    test "returns :error on malformed / empty input" do
      assert RTK.parse_rtk_json("not json") == :error
      assert RTK.parse_rtk_json(Jason.encode!(%{"daily" => []})) == :error
    end
  end

  test "rtk_state / rtk_savings_state report typed atoms" do
    assert is_atom(RTK.rtk_state())
    assert is_atom(RTK.rtk_savings_state())
  end
end
