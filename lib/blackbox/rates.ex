defmodule Blackbox.Rates do
  @moduledoc """
  Canonical per-model pricing for blackbox.

  Ported from skeleton-crew's `Crew.Pricing`. Reads `priv/pricing.yaml` once at
  boot, exposes the canonical per-million rates (with family + fallback
  matching), warns once per BEAM lifecycle when `last_verified` is more than 90
  days old, and on boot upserts every yaml model into `model_rates`
  (`source='pricing.yaml'`).

  Unknown / local models default to zero-cost rates unless configured via
  `:blackbox, :model_rate_overrides` (a `%{model => %{input_per_m:, ...}}` map),
  which are also written to `model_rates` (`source='override'`).

  Rate shape is `%{input_per_m, output_per_m, cache_read_per_m,
  cache_write_per_m}` — note this differs from crew's `cached_input_per_m`
  naming; blackbox uses the canonical-store column names throughout.
  """

  use GenServer

  require Logger

  alias Blackbox.Store

  @pricing_path "pricing.yaml"
  @stale_threshold_days 90

  @zero_rate %{
    input_per_m: 0.0,
    output_per_m: 0.0,
    cache_read_per_m: 0.0,
    cache_write_per_m: 0.0
  }

  # -------------------------------------------------------------------
  # Public API
  # -------------------------------------------------------------------

  def start_link(opts) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  @doc """
  Per-million rates for a model (family match → fallback → configured override →
  zero). Never raises; unknown models resolve to zero-cost unless overridden.
  """
  @spec rates_for(String.t()) :: %{
          input_per_m: float(),
          output_per_m: float(),
          cache_read_per_m: float(),
          cache_write_per_m: float()
        }
  def rates_for(model) when is_binary(model) do
    GenServer.call(__MODULE__, {:rates, model})
  end

  @doc """
  Estimate cost (USD) for a token breakdown using the model's canonical rates.
  """
  @spec estimate(String.t(), %{optional(atom()) => non_neg_integer()}) :: float()
  def estimate(model, tokens) when is_binary(model) and is_map(tokens) do
    r = rates_for(model)
    cost_from_rates(r, tokens)
  end

  @doc """
  Pure cost computation from an already-resolved rate map + token buckets.
  Exposed so `Blackbox.Metrics` can price without a GenServer round-trip per row
  (it snapshots `model_rates` once).
  """
  @spec cost_from_rates(map(), map()) :: float()
  def cost_from_rates(r, tokens) when is_map(r) and is_map(tokens) do
    input = tok(tokens, :input_tokens)
    output = tok(tokens, :output_tokens)
    cache_read = tok(tokens, :cache_read_tokens)
    cache_write = tok(tokens, :cache_write_tokens)
    reasoning = tok(tokens, :reasoning_tokens)

    cost =
      input * get(r, :input_per_m) / 1_000_000 +
        (output + reasoning) * get(r, :output_per_m) / 1_000_000 +
        cache_read * get(r, :cache_read_per_m) / 1_000_000 +
        cache_write * get(r, :cache_write_per_m) / 1_000_000

    Float.round(cost, 6)
  end

  @doc """
  Pure rate resolution against a `%{model_key => rate_map}` snapshot (e.g.
  `Store.all_model_rates/1`). Applies the same family / longest-prefix matching
  as `rates_for/1` but with no GenServer — used by `Blackbox.Metrics` so it
  stays store-only. Unknown models resolve to zero unless hosted-like (then the
  `gpt-5` fallback key, if present).
  """
  @spec match(map(), String.t()) :: map()
  def match(rates_map, model) when is_map(rates_map) and is_binary(model) do
    cond do
      r = Map.get(rates_map, model) -> r
      r = family_from_map(rates_map, model) -> r
      hosted_like?(model) -> Map.get(rates_map, "gpt-5", @zero_rate)
      true -> @zero_rate
    end
  end

  def match(_rates_map, _model), do: @zero_rate

  defp family_from_map(rates_map, model) do
    cond do
      String.contains?(model, "opus") -> Map.get(rates_map, "opus")
      String.contains?(model, "sonnet") -> Map.get(rates_map, "sonnet")
      String.contains?(model, "haiku") -> Map.get(rates_map, "haiku")
      true -> longest_prefix_from_map(rates_map, model)
    end
  end

  defp longest_prefix_from_map(rates_map, model) do
    rates_map
    |> Map.keys()
    |> Enum.filter(&String.starts_with?(model, &1))
    |> Enum.sort_by(&String.length/1, :desc)
    |> case do
      [key | _] -> Map.get(rates_map, key)
      [] -> nil
    end
  end

  @doc "Full parsed yaml state (diagnostics/tests)."
  def all, do: GenServer.call(__MODULE__, :all)

  @doc "last_verified date string from the yaml."
  def last_verified, do: GenServer.call(__MODULE__, :last_verified)

  # -------------------------------------------------------------------
  # GenServer
  # -------------------------------------------------------------------

  @impl true
  def init(opts) do
    data =
      case load(opts[:pricing_path]) do
        {:ok, data} ->
          warn_if_stale(data)
          data

        {:error, reason} ->
          Logger.error("Blackbox.Rates failed to load #{@pricing_path}: #{inspect(reason)}")
          %{"models" => %{}, "fallback" => "gpt-5", "last_verified" => "1970-01-01"}
      end

    state = %{data: data, overrides: normalize_overrides(overrides_config())}

    seed_model_rates(state)

    {:ok, state}
  end

  @impl true
  def handle_call({:rates, model}, _from, state) do
    {:reply, lookup(state, model), state}
  end

  @impl true
  def handle_call(:all, _from, state), do: {:reply, state.data, state}

  @impl true
  def handle_call(:last_verified, _from, state),
    do: {:reply, Map.get(state.data, "last_verified"), state}

  # -------------------------------------------------------------------
  # Seeding model_rates
  # -------------------------------------------------------------------

  defp seed_model_rates(state) do
    effective = Map.get(state.data, "last_verified")

    Store.with_conn(fn conn ->
      models = Map.get(state.data, "models", %{})

      Enum.each(models, fn {model, raw} ->
        r = normalize(raw)

        Store.upsert_model_rate(conn, %{
          model: model,
          input_per_m: r.input_per_m,
          output_per_m: r.output_per_m,
          cache_read_per_m: r.cache_read_per_m,
          cache_write_per_m: r.cache_write_per_m,
          effective_date: effective,
          source: "pricing.yaml"
        })
      end)

      Enum.each(state.overrides, fn {model, r} ->
        Store.upsert_model_rate(conn, %{
          model: model,
          input_per_m: r.input_per_m,
          output_per_m: r.output_per_m,
          cache_read_per_m: r.cache_read_per_m,
          cache_write_per_m: r.cache_write_per_m,
          effective_date: effective,
          source: "override"
        })
      end)
    end)
  rescue
    e -> Logger.warning("Blackbox.Rates seed_model_rates failed: #{inspect(e)}")
  end

  # -------------------------------------------------------------------
  # Lookup / normalization
  # -------------------------------------------------------------------

  defp lookup(state, model) do
    models = Map.get(state.data, "models", %{})
    fallback = Map.get(state.data, "fallback", "gpt-5")

    cond do
      raw = Map.get(models, model) ->
        normalize(raw)

      raw = family_match(models, model) ->
        normalize(raw)

      override = Map.get(state.overrides, model) ->
        override

      raw = Map.get(models, fallback) ->
        # Unknown model, no override: fall back to the conservative default
        # ONLY when it looks like a hosted model; otherwise zero-cost. We keep
        # crew's behavior (fallback) for hosted names but let local/unknown be
        # zero so on-prem models don't get phantom-billed.
        if hosted_like?(model), do: normalize(raw), else: @zero_rate

      true ->
        @zero_rate
    end
  end

  defp hosted_like?(model) when is_binary(model) do
    String.starts_with?(model, "gpt-") or String.starts_with?(model, "claude-") or
      String.contains?(model, "opus") or String.contains?(model, "sonnet") or
      String.contains?(model, "haiku")
  end

  defp family_match(models, model) when is_binary(model) do
    cond do
      String.contains?(model, "opus") -> Map.get(models, "opus")
      String.contains?(model, "sonnet") -> Map.get(models, "sonnet")
      String.contains?(model, "haiku") -> Map.get(models, "haiku")
      true -> longest_prefix_match(models, model)
    end
  end

  defp family_match(_, _), do: nil

  defp longest_prefix_match(models, model) do
    models
    |> Map.keys()
    |> Enum.filter(&String.starts_with?(model, &1))
    |> Enum.sort_by(&String.length/1, :desc)
    |> case do
      [key | _] -> Map.get(models, key)
      [] -> nil
    end
  end

  # crew's yaml uses `cached_input_per_m`; map it to blackbox's
  # `cache_read_per_m` column name. cache_write defaults to input when absent.
  defp normalize(raw) when is_map(raw) do
    input = get_num(raw, "input_per_m", 0.0)

    %{
      input_per_m: input,
      output_per_m: get_num(raw, "output_per_m", 0.0),
      cache_read_per_m: get_num(raw, "cached_input_per_m", 0.0),
      cache_write_per_m: get_num(raw, "cache_write_per_m", input)
    }
  end

  defp normalize(_), do: @zero_rate

  defp normalize_overrides(map) when is_map(map) do
    Map.new(map, fn {model, r} ->
      {to_string(model),
       %{
         input_per_m: get_num_atom(r, :input_per_m, 0.0),
         output_per_m: get_num_atom(r, :output_per_m, 0.0),
         cache_read_per_m: get_num_atom(r, :cache_read_per_m, 0.0),
         cache_write_per_m: get_num_atom(r, :cache_write_per_m, 0.0)
       }}
    end)
  end

  defp normalize_overrides(_), do: %{}

  defp overrides_config, do: Application.get_env(:blackbox, :model_rate_overrides, %{})

  defp get(map, key), do: Map.get(map, key, 0.0)
  defp tok(map, key), do: max(Map.get(map, key, 0) || 0, 0)

  defp get_num(map, key, default) do
    case Map.get(map, key, default) do
      n when is_number(n) -> n / 1
      _ -> default
    end
  end

  defp get_num_atom(map, key, default) do
    case Map.get(map, key, default) do
      n when is_number(n) -> n / 1
      _ -> default
    end
  end

  # -------------------------------------------------------------------
  # Loading + staleness
  # -------------------------------------------------------------------

  defp load(explicit_path) do
    path = explicit_path || Path.join(:code.priv_dir(:blackbox), @pricing_path)

    case YamlElixir.read_from_file(path) do
      {:ok, data} -> {:ok, data}
      {:error, _} = err -> err
    end
  end

  defp warn_if_stale(state) do
    last_verified = Map.get(state, "last_verified")

    with {:ok, dt} <- parse_date(last_verified),
         days when days > @stale_threshold_days <- days_since(dt) do
      Logger.warning(
        "Blackbox.Rates: priv/pricing.yaml last_verified=#{last_verified} is #{days} days old " <>
          "(>#{@stale_threshold_days}). Recheck provider pricing and bump last_verified."
      )
    else
      _ -> :ok
    end
  end

  defp parse_date(nil), do: :error

  defp parse_date(s) when is_binary(s) do
    case Date.from_iso8601(s) do
      {:ok, d} -> {:ok, d}
      _ -> :error
    end
  end

  defp days_since(d), do: Date.diff(Date.utc_today(), d)
end
