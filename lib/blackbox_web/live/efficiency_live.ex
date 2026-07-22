defmodule BlackboxWeb.EfficiencyLive do
  @moduledoc """
  Efficiency dashboard — blackbox's headline product page (`/`).

  Source-neutral: reads ONLY `Blackbox.Metrics` over the canonical store, so it
  renders identically no matter which adapters (claude/codex/skeleton-crew, and
  later litellm/push) fed the data. Headline lens is waste-inclusive — all
  tokens in the window divided by story points delivered.

  10s poll to refresh (blackbox is a separate BEAM with no cross-process event
  feed), matching the ported Ledger/Vitals pages.
  """

  use BlackboxWeb, :live_view

  alias Blackbox.Metrics

  @window_options [
    {"7 days", 7},
    {"14 days", 14},
    {"30 days", 30},
    {"All time", :all}
  ]
  @default_window 30

  @impl true
  def mount(_params, _session, socket) do
    if connected?(socket), do: :timer.send_interval(10_000, :requery)

    {:ok,
     socket
     |> assign(:page_title, "Efficiency")
     |> assign(:current_page, :efficiency)
     |> assign(:window_options, @window_options)
     |> assign(:window, @default_window)
     |> assign(:window_label, window_label(@default_window))
     |> assign(:tag, nil)
     |> load()}
  end

  @impl true
  def handle_info(:requery, socket), do: {:noreply, load(socket)}

  @impl true
  def handle_event("window_changed", params, socket) do
    window = parse_window(params["window"])
    tag = parse_tag(params["tag"])

    {:noreply,
     socket
     |> assign(:window, window)
     |> assign(:window_label, window_label(window))
     |> assign(:tag, tag)
     |> load()}
  end

  defp parse_tag(nil), do: nil
  defp parse_tag(""), do: nil
  defp parse_tag("__all__"), do: nil
  defp parse_tag(tag) when is_binary(tag), do: tag

  defp parse_window("all"), do: :all

  defp parse_window(raw) do
    case Integer.parse(to_string(raw)) do
      {n, _} when n in [7, 14, 30] -> n
      _ -> @default_window
    end
  end

  defp window_value(:all), do: "all"
  defp window_value(n), do: Integer.to_string(n)

  defp window_label(window) do
    case Enum.find(@window_options, fn {_, w} -> w == window end) do
      {label, _} -> label
      _ -> to_string(window)
    end
  end

  defp load(socket) do
    window = socket.assigns.window
    tag = socket.assigns.tag

    socket
    |> assign(:summary, safe(fn -> Metrics.fleet_summary(window, tag) end, empty_summary()))
    |> assign(:by_tag, safe(fn -> Metrics.by_tag(window) end, []))
    |> assign(:by_model, safe(fn -> Metrics.by_model(window) end, []))
    |> assign(:by_source, safe(fn -> Metrics.by_source(window) end, []))
    |> assign(:tag_options, safe(fn -> Metrics.distinct_tags() end, []))
    |> assign(:coverage, safe(fn -> Metrics.coverage() end, []))
    |> assign(:totals, safe(fn -> Metrics.totals() end, %{usage_events: 0, work_units: 0}))
  end

  defp safe(fun, fallback) do
    fun.()
  rescue
    _ -> fallback
  catch
    _, _ -> fallback
  end

  defp empty_summary do
    %{
      window: :all,
      tokens_total: 0,
      sp_delivered: 0.0,
      tokens_per_sp: 0,
      cost_usd: 0.0,
      cost_per_sp: 0.0,
      sp_per_day: 0.0,
      spend_per_day: 0.0,
      cache_hit_ratio: 0.0,
      delivered_days: 0,
      tag: nil
    }
  end

  @impl true
  def render(assigns) do
    ~H"""
    <form phx-change="window_changed" class="ledger-lookback">
      <label class="ledger-lookback__label">
        <span class="muted small">Window:</span>
        <select name="window" class="ledger-lookback__select">
          <option
            :for={{label, w} <- @window_options}
            value={window_value(w)}
            selected={w == @window}
          >
            {label}
          </option>
        </select>
      </label>
      <label class="ledger-lookback__label">
        <span class="muted small">Tag:</span>
        <select name="tag" class="ledger-lookback__select">
          <option value="__all__" selected={is_nil(@tag)}>All tags</option>
          <option :for={t <- @tag_options} value={t} selected={t == @tag}>{t}</option>
        </select>
        <span class="ledger-lookback__spinner" aria-hidden="true">⟳</span>
        <span class="ledger-lookback__spinner-text muted small">loading…</span>
      </label>
    </form>

    <.card title={fleet_title(@window_label, @tag)}>
      <div class="hero-grid">
        <.hero_metric label="Tokens / SP" value={format_count(@summary.tokens_per_sp)} tone={:info} />
        <.hero_metric label="$ / SP" value={"$#{format_money(@summary.cost_per_sp)}"} tone={:info} />
        <.hero_metric label="SP / day" value={format_rate(@summary.sp_per_day)} tone={:info} />
        <.hero_metric
          label="Spend / day"
          value={"$#{format_money(@summary.spend_per_day)}"}
          tone={:info}
        />
        <.hero_metric label="SP delivered" value={format_rate(@summary.sp_delivered)} tone={:info} />
        <.hero_metric label="Fleet tokens" value={format_count(@summary.tokens_total)} tone={:info} />
        <.hero_metric label="Fleet spend" value={"$#{format_money(@summary.cost_usd)}"} tone={:info} />
        <.hero_metric
          label="Cache hit ratio"
          value={format_pct(@summary.cache_hit_ratio)}
          tone={:info}
        />
      </div>
      <p class="muted small">
        {tag_note(@tag)} Cost uses reported spend when a source provides it,
        otherwise prices tokens via <code>model_rates</code> (pricing.yaml).
      </p>
    </.card>

    <.card title={"Per tag (#{@window_label})"}>
      <.breakdown_table rows={@by_tag} label="Tag" />
      <p class="muted small">
        Tags are multi-valued: an event counts under EACH of its tags, so this
        column's sum can exceed the fleet total above.
      </p>
    </.card>

    <.card title={"Per source (#{@window_label})"}>
      <.breakdown_table rows={@by_source} label="Source" />
    </.card>

    <.card title={"Per model (#{@window_label})"}>
      <.breakdown_table rows={@by_model} label="Model" />
    </.card>

    <.card title="Source coverage">
      <div class="coverage-chips">
        <span :for={c <- @coverage} class={["pill", coverage_tone(c)]}>
          {c.source} · {c.items} · {last_scan(c.last_scan_at)}
        </span>
      </div>
      <p class="muted small">
        {@totals.usage_events} usage events · {@totals.work_units} work units in the
        canonical store. Chips show each adapter's tracked items and last scan time.
      </p>
    </.card>
    """
  end

  attr :rows, :list, required: true
  attr :label, :string, required: true

  defp breakdown_table(assigns) do
    ~H"""
    <table :if={@rows != []} class="shift">
      <thead>
        <tr>
          <th>{@label}</th>
          <th class="num">Tokens</th>
          <th class="num">Cost</th>
          <th class="num">Cache hit</th>
        </tr>
      </thead>
      <tbody>
        <tr :for={r <- @rows}>
          <td>{r.key}</td>
          <td class="num">{format_count(r.tokens)}</td>
          <td class="num">${format_money(r.cost_usd)}</td>
          <td class="num">{format_pct(r.cache_hit_ratio)}</td>
        </tr>
      </tbody>
    </table>
    <p :if={@rows == []} class="muted small">No usage in this window.</p>
    """
  end

  defp fleet_title(window_label, nil),
    do: "Fleet efficiency — tokens per story point (#{window_label})"

  defp fleet_title(window_label, tag),
    do: "Efficiency for tag ‘#{tag}’ — tokens per story point (#{window_label})"

  defp tag_note(nil),
    do:
      "Waste-inclusive fleet lens: every tag's tokens in the window divided by " <>
        "story points delivered."

  defp tag_note(tag),
    do:
      "Scoped to tag ‘#{tag}’: tokens from events carrying the tag over story " <>
        "points from work units carrying it."

  defp coverage_tone(%{last_scan_at: nil}), do: "pill--muted"
  defp coverage_tone(%{items: 0}), do: "pill--warn"
  defp coverage_tone(_), do: "pill--ok"

  defp last_scan(nil), do: "never"

  defp last_scan(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> Calendar.strftime(dt, "%Y-%m-%d %H:%M UTC")
      _ -> iso
    end
  end

  # --- formatters ---

  defp format_money(n) when is_number(n), do: :erlang.float_to_binary(n * 1.0, decimals: 2)
  defp format_money(_), do: "0.00"

  defp format_rate(n) when is_number(n), do: :erlang.float_to_binary(n * 1.0, decimals: 2)
  defp format_rate(_), do: "0.00"

  defp format_pct(n) when is_number(n), do: "#{round(n * 100)}%"
  defp format_pct(_), do: "0%"

  defp format_count(n) when is_integer(n) and n >= 1_000_000,
    do: "#{Float.round(n / 1_000_000, 2)}M"

  defp format_count(n) when is_integer(n) and n >= 1000, do: "#{Float.round(n / 1000, 1)}k"
  defp format_count(n) when is_integer(n), do: Integer.to_string(n)
  defp format_count(n) when is_float(n), do: format_count(round(n))
  defp format_count(_), do: "0"
end
