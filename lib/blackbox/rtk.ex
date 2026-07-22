defmodule Blackbox.RTK do
  @moduledoc """
  RTK cost/savings source — the only external shell-out blackbox retains.

  Ported from the RTK slice of `Crew.CostSync`. Fetches:

    * `fetch_rtk_economics/0` — daily cost + savings from
      `rtk cc-economics --format json -d` (the all-time Claude spend spine).
    * `fetch_rtk_savings/0` — real, per-command-capped RTK `saved_tokens` from
      RTK's `history.db`.

  A single-flight GenServer serializes concurrent fetches (keys `:rtk` /
  `:rtk_savings`) behind one shell-out, caching results in `:persistent_term`
  for `@cache_ttl_ms`. The GenServer is OPTIONAL: if it isn't running (tests,
  isolated builds) callers fall back to a direct, cached fetch — same as
  skeleton-crew. Graceful degradation: rtk binary / history.db missing → a
  typed state (`rtk_state/0`, `rtk_savings_state/0`) plus an empty result.

  Blackbox never writes the events.db; RTK reads its own separate `history.db`
  read-only.
  """

  use GenServer
  require Logger

  @cache_ttl_ms 5 * 60_000
  @rtk_path Application.compile_env(:blackbox, :rtk_path, "/opt/homebrew/bin/rtk")

  # Per-command cap on RTK saved_tokens (defends against the upstream uncapped
  # giant-file baseline bug). No real CLI output exceeds the context window.
  @rtk_cmd_cap 1_000_000

  # Hard ceiling on the background `rtk cc-economics` shell-out.
  @rtk_cmd_timeout_ms 120_000
  # Page read-path budget: serve stale/empty after this rather than blocking a
  # /ledger render on a cold fetch.
  @rtk_page_budget_ms 2_000

  # ------------------------------------------------------------------
  # Public API
  # ------------------------------------------------------------------

  def start_link(opts \\ []) do
    name = Keyword.get(opts, :name, __MODULE__)
    GenServer.start_link(__MODULE__, opts, name: name)
  end

  @doc "Hard wall-clock ceiling for the background `rtk cc-economics` shell-out (ms)."
  @spec rtk_cmd_timeout_ms() :: pos_integer()
  def rtk_cmd_timeout_ms, do: @rtk_cmd_timeout_ms

  @doc "Render-path budget: how long callers wait before serving stale/empty (ms)."
  @spec rtk_page_budget_ms() :: pos_integer()
  def rtk_page_budget_ms, do: @rtk_page_budget_ms

  @doc """
  Fetch daily cost + savings from `rtk cc-economics --format json -d`.
  Returns `{:ok, %{daily: [...], totals: %{...}}}` or `:error`.
  """
  @spec fetch_rtk_economics() :: {:ok, map()} | :error
  def fetch_rtk_economics do
    cached = :persistent_term.get({__MODULE__, :rtk_cache}, nil)
    cached_at = :persistent_term.get({__MODULE__, :rtk_cached_at}, 0)
    now = System.system_time(:millisecond)

    cond do
      cached != nil and now - cached_at < @cache_ttl_ms ->
        {:ok, cached}

      gen_pid = Process.whereis(__MODULE__) ->
        try do
          GenServer.call(gen_pid, {:fetch, :rtk}, @rtk_page_budget_ms)
        catch
          :exit, _ -> if cached, do: {:ok, cached}, else: :error
        end

      true ->
        case do_fetch_rtk() do
          {:ok, data} ->
            :persistent_term.put({__MODULE__, :rtk_cache}, data)
            :persistent_term.put({__MODULE__, :rtk_cached_at}, now)
            {:ok, data}

          :error ->
            if cached do
              {:ok, cached}
            else
              empty = empty_rtk_totals()
              :persistent_term.put({__MODULE__, :rtk_cache}, empty)
              :persistent_term.put({__MODULE__, :rtk_cached_at}, now)
              {:ok, empty}
            end
        end
    end
  end

  @doc "Real, per-command-capped RTK savings from RTK's history.db."
  @spec fetch_rtk_savings() :: {:ok, map()} | :error
  def fetch_rtk_savings, do: read_cached(:rtk_savings, &do_fetch_rtk_savings/0)

  @doc """
  Typed visibility-gate state for the RTK economics fetch. One of
  `:available | :tool_not_found | :tool_errored | :tool_timeout | :no_data |
  :skipped | :unknown`.
  """
  @spec rtk_state() :: atom()
  def rtk_state, do: :persistent_term.get({__MODULE__, :rtk_state}, :unknown)

  @spec rtk_savings_state() :: atom()
  def rtk_savings_state, do: :persistent_term.get({__MODULE__, :rtk_savings_state}, :unknown)

  # ------------------------------------------------------------------
  # GenServer: single-flight gate for shell-outs
  # ------------------------------------------------------------------

  @impl true
  def init(_opts), do: {:ok, %{in_flight: %{}}}

  @impl true
  def handle_call({:fetch, key}, from, state) do
    {cache_key, cached_at_key} = persist_keys(key)
    cached = :persistent_term.get(cache_key, nil)
    cached_at = :persistent_term.get(cached_at_key, 0)
    now = System.system_time(:millisecond)

    cond do
      cached != nil and now - cached_at < @cache_ttl_ms ->
        {:reply, format_reply(key, {:cached, cached}), state}

      Map.has_key?(state.in_flight, key) ->
        {ref, waiters} = Map.fetch!(state.in_flight, key)
        new_in_flight = Map.put(state.in_flight, key, {ref, [from | waiters]})
        {:noreply, %{state | in_flight: new_in_flight}}

      true ->
        task = Task.async(fn -> do_fetch_for(key) end)
        new_in_flight = Map.put(state.in_flight, key, {task.ref, [from]})
        {:noreply, %{state | in_flight: new_in_flight}}
    end
  end

  @impl true
  def handle_info({ref, result}, %{in_flight: in_flight} = state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])

    case Enum.find(in_flight, fn {_k, {r, _}} -> r == ref end) do
      {key, {^ref, waiters}} ->
        cached_before = :persistent_term.get(elem(persist_keys(key), 0), nil)
        reply = persist_and_format(key, result, cached_before)
        Enum.each(waiters, fn from -> GenServer.reply(from, reply) end)
        {:noreply, %{state | in_flight: Map.delete(in_flight, key)}}

      _ ->
        {:noreply, state}
    end
  end

  def handle_info(_msg, state), do: {:noreply, state}

  # --- per-key plumbing ---

  defp persist_keys(:rtk), do: {{__MODULE__, :rtk_cache}, {__MODULE__, :rtk_cached_at}}

  defp persist_keys(:rtk_savings),
    do: {{__MODULE__, :rtk_savings_cache}, {__MODULE__, :rtk_savings_cached_at}}

  defp do_fetch_for(:rtk), do: do_fetch_rtk()
  defp do_fetch_for(:rtk_savings), do: do_fetch_rtk_savings()

  defp persist_and_format(:rtk, {:ok, fresh}, _cached_before) do
    :persistent_term.put({__MODULE__, :rtk_cache}, fresh)
    :persistent_term.put({__MODULE__, :rtk_cached_at}, System.system_time(:millisecond))
    {:ok, fresh}
  end

  defp persist_and_format(:rtk, :error, cached_before) do
    if cached_before do
      {:ok, cached_before}
    else
      empty = empty_rtk_totals()
      :persistent_term.put({__MODULE__, :rtk_cache}, empty)
      :persistent_term.put({__MODULE__, :rtk_cached_at}, System.system_time(:millisecond))
      {:ok, empty}
    end
  end

  defp persist_and_format(:rtk_savings, {:ok, fresh}, _cached_before) do
    {cache_key, at_key} = persist_keys(:rtk_savings)
    :persistent_term.put(cache_key, fresh)
    :persistent_term.put(at_key, System.system_time(:millisecond))
    {:ok, fresh}
  end

  defp persist_and_format(:rtk_savings, :error, cached_before) do
    if cached_before, do: {:ok, cached_before}, else: :error
  end

  defp empty_rtk_totals do
    %{
      daily: [],
      totals: %{
        total_cost_usd: 0.0,
        total_savings_usd: 0.0,
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_cache_read_tokens: 0,
        total_cache_creation_tokens: 0,
        days: 0
      }
    }
  end

  defp format_reply(:rtk, {:cached, m}), do: {:ok, m}
  defp format_reply(:rtk_savings, {:cached, m}), do: {:ok, m}

  # Generic page-budget reader (mirrors fetch_rtk_economics/0).
  defp read_cached(key, do_fetch_fun) do
    {cache_key, at_key} = persist_keys(key)
    cached = :persistent_term.get(cache_key, nil)
    cached_at = :persistent_term.get(at_key, 0)
    now = System.system_time(:millisecond)

    cond do
      cached != nil and now - cached_at < @cache_ttl_ms ->
        {:ok, cached}

      gen_pid = Process.whereis(__MODULE__) ->
        try do
          GenServer.call(gen_pid, {:fetch, key}, @rtk_page_budget_ms)
        catch
          :exit, _ -> if cached, do: {:ok, cached}, else: :error
        end

      true ->
        case do_fetch_fun.() do
          {:ok, data} ->
            :persistent_term.put(cache_key, data)
            :persistent_term.put(at_key, now)
            {:ok, data}

          :error ->
            if cached, do: {:ok, cached}, else: :error
        end
    end
  end

  defp put_state(key, val), do: :persistent_term.put({__MODULE__, key}, val)

  # ------------------------------------------------------------------
  # rtk cc-economics shell-out
  # ------------------------------------------------------------------

  defp do_fetch_rtk do
    skip? = Application.get_env(:blackbox, :skip_cost_sync, false)
    if skip?, do: throw(:skip)

    if System.find_executable(@rtk_path) == nil do
      put_state(:rtk_state, :tool_not_found)
      :error
    else
      case rtk_cmd_bounded() do
        :timeout ->
          Logger.warning(
            "Blackbox.RTK: rtk did not return within #{@rtk_cmd_timeout_ms}ms — abandoning"
          )

          put_state(:rtk_state, :tool_timeout)
          :error

        {output, 0} ->
          case parse_rtk_json(:binary.copy(output)) do
            {:ok, _} = ok ->
              put_state(:rtk_state, :available)
              ok

            :error ->
              put_state(:rtk_state, :no_data)
              :error
          end

        {output, code} ->
          Logger.warning("Blackbox.RTK: rtk exited #{code}: #{String.slice(output, 0, 200)}")
          put_state(:rtk_state, :tool_errored)
          :error
      end
    end
  catch
    :skip ->
      put_state(:rtk_state, :skipped)
      :error
  end

  defp rtk_cmd_bounded do
    task =
      Task.async(fn ->
        System.cmd(@rtk_path, ["cc-economics", "--format", "json", "-d"],
          stderr_to_stdout: true,
          env: [{"HOME", System.get_env("HOME", "/root")}]
        )
      end)

    case Task.yield(task, @rtk_cmd_timeout_ms) || Task.shutdown(task, :brutal_kill) do
      {:ok, result} -> result
      _ -> :timeout
    end
  end

  @doc """
  Parse `rtk cc-economics --format json -d` and compute totals from the daily
  rows. Returns `{:ok, %{daily: [...], totals: %{...}}}` or `:error`.
  """
  @spec parse_rtk_json(binary()) :: {:ok, map()} | :error
  def parse_rtk_json(json) when is_binary(json) do
    case Jason.decode(json) do
      {:ok, %{"daily" => rows}} when is_list(rows) and rows != [] ->
        default_cpt = rows |> Enum.map(&nz(&1["weighted_input_cpt"])) |> Enum.max(fn -> 0.0 end)

        daily =
          rows
          |> Enum.map(fn d ->
            cache_read = nz(d["cc_cache_read_tokens"])

            cpt =
              if nz(d["weighted_input_cpt"]) > 0.0,
                do: nz(d["weighted_input_cpt"]),
                else: default_cpt

            %{
              date: to_string(d["label"] || ""),
              cost_usd: nz(d["cc_cost"]),
              savings_usd: cache_read * cpt * 0.9,
              input_tokens: trunc(nz(d["cc_input_tokens"])),
              output_tokens: trunc(nz(d["cc_output_tokens"])),
              cache_read_tokens: trunc(cache_read),
              cache_creation_tokens: trunc(nz(d["cc_cache_create_tokens"])),
              total_tokens: trunc(nz(d["cc_total_tokens"])),
              saved_tokens: trunc(nz(d["rtk_saved_tokens"]))
            }
          end)
          |> Enum.filter(&(&1.date != ""))

        totals_out = %{
          total_cost_usd: Enum.reduce(daily, 0.0, &(&1.cost_usd + &2)),
          total_savings_usd: Enum.reduce(daily, 0.0, &(&1.savings_usd + &2)),
          total_input_tokens: Enum.reduce(daily, 0, &(&1.input_tokens + &2)),
          total_output_tokens: Enum.reduce(daily, 0, &(&1.output_tokens + &2)),
          total_cache_read_tokens: Enum.reduce(daily, 0, &(&1.cache_read_tokens + &2)),
          total_cache_creation_tokens: Enum.reduce(daily, 0, &(&1.cache_creation_tokens + &2)),
          days: length(daily)
        }

        {:ok, %{daily: daily, totals: totals_out}}

      _ ->
        :error
    end
  rescue
    _ -> :error
  end

  defp nz(n) when is_number(n), do: n
  defp nz(_), do: 0.0

  # ------------------------------------------------------------------
  # Real, capped RTK savings from history.db (read-only)
  # ------------------------------------------------------------------

  defp do_fetch_rtk_savings do
    path = rtk_history_db_path()

    cond do
      Application.get_env(:blackbox, :skip_cost_sync, false) ->
        :error

      is_nil(path) or not File.exists?(path) ->
        put_state(:rtk_savings_state, :db_not_found)
        :error

      true ->
        try do
          {:ok, conn} = Exqlite.Sqlite3.open(path, mode: :readonly)

          try do
            sql = """
            SELECT date(timestamp) AS day, SUM(MIN(saved_tokens, ?)) AS saved
            FROM commands GROUP BY day ORDER BY day
            """

            {:ok, stmt} = Exqlite.Sqlite3.prepare(conn, sql)
            :ok = Exqlite.Sqlite3.bind(stmt, [@rtk_cmd_cap])
            rows = collect_savings_rows(conn, stmt, [])
            Exqlite.Sqlite3.release(conn, stmt)

            daily =
              Enum.map(rows, fn [day, saved] ->
                %{date: to_string(day), saved_tokens: trunc(saved || 0)}
              end)

            total = Enum.reduce(daily, 0, &(&1.saved_tokens + &2))
            put_state(:rtk_savings_state, :available)
            {:ok, %{daily: daily, total_saved: total}}
          after
            Exqlite.Sqlite3.close(conn)
          end
        rescue
          e ->
            Logger.warning("Blackbox.RTK.fetch_rtk_savings: #{Exception.message(e)}")
            put_state(:rtk_savings_state, :tool_errored)
            :error
        end
    end
  end

  defp collect_savings_rows(conn, stmt, acc) do
    case Exqlite.Sqlite3.step(conn, stmt) do
      {:row, row} -> collect_savings_rows(conn, stmt, [row | acc])
      :done -> Enum.reverse(acc)
      _ -> Enum.reverse(acc)
    end
  end

  defp rtk_history_db_path do
    Application.get_env(:blackbox, :rtk_history_db) ||
      case System.get_env("HOME") do
        nil -> nil
        home -> Path.join([home, "Library", "Application Support", "rtk", "history.db"])
      end
  end
end
