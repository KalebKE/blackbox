defmodule BlackboxWeb.CoreComponents do
  @moduledoc """
  Core UI components for Blackbox.

  Ported from skeleton-crew's `Crew.Web.CoreComponents`. Deliberately minimal —
  no Tailwind, no daisyUI, no heroicons. Plain semantic HTML styled by the
  hand-written classes in `priv/static/assets/css/app.css`.
  """

  use Phoenix.Component

  attr :id, :string, default: nil
  attr :flash, :map, default: %{}
  attr :kind, :atom, values: [:info, :error]
  slot :inner_block

  def flash(assigns) do
    assigns = assign_new(assigns, :id, fn -> "flash-#{assigns.kind}" end)

    ~H"""
    <div
      :if={msg = render_slot(@inner_block) || Phoenix.Flash.get(@flash, @kind)}
      id={@id}
      role="alert"
      class={["flash", "flash--#{@kind}"]}
    >
      {msg}
    </div>
    """
  end

  @doc """
  Colored status pill — `tone` is one of `:ok`, `:warn`, `:fail`, `:info`,
  `:muted`.
  """
  attr :tone, :atom, default: :info, values: [:ok, :warn, :fail, :info, :muted]
  attr :class, :string, default: ""
  slot :inner_block, required: true

  def pill(assigns) do
    ~H"""
    <span class={["pill", "pill--#{@tone}", @class]}>
      {render_slot(@inner_block)}
    </span>
    """
  end

  @doc "Small headline metric — `label` short name, `value` formatted string."
  attr :label, :string, required: true
  attr :value, :string, required: true
  attr :tone, :atom, default: :info

  def metric(assigns) do
    ~H"""
    <div class={["metric", "metric--#{@tone}"]}>
      <div class="metric-label">{@label}</div>
      <div class="metric-value">{@value}</div>
    </div>
    """
  end

  @doc "A simple bordered section with a heading."
  attr :title, :string, required: true
  slot :inner_block, required: true
  slot :actions

  def card(assigns) do
    ~H"""
    <section class="card">
      <header class="card-header">
        <h2>{@title}</h2>
        <div :if={@actions != []} class="card-actions">
          {render_slot(@actions)}
        </div>
      </header>
      <div class="card-body">
        {render_slot(@inner_block)}
      </div>
    </section>
    """
  end

  @doc """
  Hero metric — big number + optional sparkline + delta + tone.
  """
  attr :label, :string, required: true
  attr :value, :string, required: true
  attr :tone, :atom, default: :info, values: [:ok, :warn, :fail, :info, :muted]
  attr :delta, :any, default: nil
  attr :points, :list, default: []
  attr :unit, :string, default: ""

  def hero_metric(assigns) do
    ~H"""
    <div class={["hero-metric", "hero-metric--#{@tone}"]}>
      <div class="hero-metric-label">{@label}</div>
      <div class="hero-metric-value">
        {@value}<span :if={@unit != ""} class="hero-metric-unit">{@unit}</span>
      </div>
      <.sparkline :if={@points != []} points={@points} tone={@tone} />
      <div :if={not is_nil(@delta)} class={["hero-metric-delta", delta_class(@delta)]}>
        {delta_arrow(@delta)} {format_delta(@delta)}
      </div>
    </div>
    """
  end

  defp delta_arrow(d) when is_number(d) and d > 0, do: "↑"
  defp delta_arrow(d) when is_number(d) and d < 0, do: "↓"
  defp delta_arrow(_), do: "·"

  defp delta_class(d) when is_number(d) and d > 0, do: "delta--up"
  defp delta_class(d) when is_number(d) and d < 0, do: "delta--down"
  defp delta_class(_), do: "delta--flat"

  defp format_delta(d) when is_number(d) do
    "#{abs(round(d * 100))}%"
  end

  defp format_delta(_), do: ""

  @doc "Inline-SVG sparkline. `points` is a list of numbers."
  attr :points, :list, required: true
  attr :tone, :atom, default: :info, values: [:ok, :warn, :fail, :info, :muted]
  attr :width, :integer, default: 100
  attr :height, :integer, default: 24

  def sparkline(assigns) do
    assigns =
      assign(assigns, :path_d, sparkline_path(assigns.points, assigns.width, assigns.height))

    ~H"""
    <svg
      class={["sparkline", "sparkline--#{@tone}"]}
      viewBox={"0 0 #{@width} #{@height}"}
      preserveAspectRatio="none"
      width={@width}
      height={@height}
      role="img"
      aria-label="trend"
    >
      <path d={@path_d} fill="none" stroke="currentColor" stroke-width="1.5" />
    </svg>
    """
  end

  defp sparkline_path([], _w, _h), do: ""

  defp sparkline_path([_single], _w, _h), do: ""

  defp sparkline_path(points, w, h) do
    {min, max} = Enum.min_max(points)
    range = if max - min == 0, do: 1.0, else: max - min
    n = length(points)
    step = w / max(n - 1, 1)

    points
    |> Enum.with_index()
    |> Enum.map(fn {v, i} ->
      x = i * step
      y = h - (v - min) / range * h
      {x, y}
    end)
    |> Enum.reduce({"", true}, fn {x, y}, {acc, first?} ->
      cmd = if first?, do: "M", else: "L"
      seg = "#{cmd}#{Float.round(x, 2)},#{Float.round(y * 1.0, 2)}"
      {acc <> seg <> " ", false}
    end)
    |> elem(0)
    |> String.trim()
  end

  @doc """
  Parity block row — same metric across multiple agent contexts.
  """
  attr :label, :string, required: true
  attr :cols, :list, required: true
  attr :help, :string, default: nil

  def parity_row(assigns) do
    ~H"""
    <tr class="parity-row">
      <th class="parity-row-label">
        {@label}
        <span :if={@help} class="parity-row-help" title={@help}>(?)</span>
      </th>
      <td :for={col <- @cols} class={["parity-row-cell", parity_cell_class(col)]}>
        {parity_cell_text(col)}
      </td>
    </tr>
    """
  end

  defp parity_cell_text({_label, value, _tone}), do: value
  defp parity_cell_text({_label, value}), do: value

  defp parity_cell_class({_label, _value, tone}) when is_atom(tone), do: "parity-cell--#{tone}"
  defp parity_cell_class(_), do: "parity-cell--info"

  @doc "Tab strip — pure LiveView state."
  attr :active, :atom, required: true
  attr :tabs, :list, required: true
  attr :event, :string, default: "set_tab"

  def tabs(assigns) do
    ~H"""
    <nav class="tabs" role="tablist">
      <button
        :for={{key, label} <- @tabs}
        class={["tab", if(key == @active, do: "tab--active", else: "")]}
        phx-click={@event}
        phx-value-tab={Atom.to_string(key)}
        role="tab"
        aria-selected={if key == @active, do: "true", else: "false"}
      >
        {label}
      </button>
    </nav>
    """
  end

  @doc "Horizontal stacked bar with optional segments."
  attr :label, :string, required: true
  attr :segments, :list, required: true
  attr :total, :any, default: nil
  attr :right_label, :string, default: nil

  def bar_row(assigns) do
    total = assigns.total || Enum.reduce(assigns.segments, 0, &(&1.value + &2))
    assigns = assign(assigns, :total, total)

    ~H"""
    <div class="bar-row">
      <div class="bar-row-label">{@label}</div>
      <div class="bar-row-track">
        <div
          :for={seg <- @segments}
          class={["bar-seg", "bar-seg--#{seg.tone || :info}"]}
          style={"width: #{bar_pct(seg.value, @total)}%"}
          title={"#{seg.label}: #{seg.value}"}
        >
        </div>
      </div>
      <div :if={@right_label} class="bar-row-right">{@right_label}</div>
    </div>
    """
  end

  defp bar_pct(_v, 0), do: 0

  defp bar_pct(v, t) when is_number(v) and is_number(t) and t > 0,
    do: Float.round(v / t * 100, 2)

  defp bar_pct(_, _), do: 0

  @doc "Window toggle (1h / 24h / 7d)."
  attr :active, :atom, required: true
  attr :options, :list, default: [{:h1, "1h"}, {:h24, "24h"}, {:d7, "7d"}]
  attr :event, :string, default: "set_window"

  def window_toggle(assigns) do
    ~H"""
    <div class="window-toggle" role="group" aria-label="Time window">
      <button
        :for={{key, label} <- @options}
        class={["window-toggle-button", if(key == @active, do: "active", else: "")]}
        phx-click={@event}
        phx-value-window={Atom.to_string(key)}
      >
        {label}
      </button>
    </div>
    """
  end

  @doc "Yellow strip listing data gaps."
  attr :gaps, :list, required: true

  def gap_banner(assigns) do
    ~H"""
    <div :if={@gaps != []} class="gap-banner" role="status">
      <strong>Data gaps</strong>
      — values shown above are partial:
      <ul>
        <li :for={{metric, side, reason} <- @gaps}>
          <code>{metric}</code> · <em>{side}</em> · {reason}
        </li>
      </ul>
    </div>
    """
  end

  @doc """
  Daily stacked bars for vendor split. Each `series` entry:
  `%{label, color_class, data: [%{date_iso, value}]}`. All series must share
  the same set of date_iso keys (use `Blackbox.Queries.vendor_daily_breakdown/1`
  which fills empty days).
  """
  attr :series, :list, required: true
  attr :height_px, :integer, default: 120
  attr :unit, :string, default: ""
  attr :with_axes, :boolean, default: false

  def stacked_bar_daily(assigns) do
    days = build_stacked_days(assigns.series)

    max_total =
      days
      |> Enum.map(fn d -> Enum.sum(Enum.map(d.stacks, & &1.value)) end)
      |> Enum.max(fn -> 0 end)

    y_ticks = compute_y_ticks(max_total)

    assigns =
      assigns
      |> assign(:days, days)
      |> assign(:max_total, max_total)
      |> assign(:y_ticks, y_ticks)

    ~H"""
    <div class={"stacked-bar-daily" <> if(@with_axes, do: " stacked-bar-daily--with-axes", else: "")}>
      <div :if={@with_axes} class="stacked-bar-daily__plot">
        <div class="stacked-bar-daily__y-axis" style={"height: #{@height_px}px"}>
          <span :for={tick <- @y_ticks} class="stacked-bar-daily__y-tick">
            {format_count(tick)}{@unit}
          </span>
        </div>
        <div class="stacked-bar-daily__chart-wrap">
          <div class="stacked-bar-daily__chart" style={"height: #{@height_px}px"}>
            <div
              :for={day <- @days}
              class="stacked-bar-daily__col"
              title={day_tooltip(day, @unit)}
            >
              <div
                :for={stack <- day.stacks}
                class={"stacked-bar-daily__seg stacked-bar-daily__seg--" <> stack.color_class}
                style={"height: #{seg_pct(stack.value, @max_total)}%"}
              />
            </div>
          </div>
          <div class="stacked-bar-daily__x-axis">
            <span :for={day <- @days} class="stacked-bar-daily__x-tick">
              {format_md(day.date_iso)}
            </span>
          </div>
        </div>
      </div>

      <div :if={not @with_axes} class="stacked-bar-daily__chart" style={"height: #{@height_px}px"}>
        <div
          :for={day <- @days}
          class="stacked-bar-daily__col"
          title={day_tooltip(day, @unit)}
        >
          <div
            :for={stack <- day.stacks}
            class={"stacked-bar-daily__seg stacked-bar-daily__seg--" <> stack.color_class}
            style={"height: #{seg_pct(stack.value, @max_total)}%"}
          />
        </div>
      </div>

      <div class="stacked-bar-daily__legend">
        <span :for={s <- @series}>
          <span class={"stacked-bar-daily__swatch stacked-bar-daily__seg--" <> s.color_class}></span>
          <span>{s.label}</span>
        </span>
        <span :if={@max_total > 0} class="stacked-bar-daily__total">
          peak {format_count(@max_total)}{@unit}/day
        </span>
      </div>
    </div>
    """
  end

  defp compute_y_ticks(0), do: [0, 0, 0, 0, 0]

  defp compute_y_ticks(max) when is_number(max) do
    [max, max * 0.75, max * 0.5, max * 0.25, 0]
    |> Enum.map(&round/1)
  end

  defp compute_y_ticks(_), do: [0, 0, 0, 0, 0]

  defp format_md(<<_y::binary-size(4), "-", m::binary-size(2), "-", d::binary-size(2)>>) do
    "#{String.trim_leading(m, "0")}/#{String.trim_leading(d, "0")}"
  end

  defp format_md(s) when is_binary(s), do: String.slice(s, -5, 5)
  defp format_md(_), do: ""

  defp day_tooltip(day, unit) do
    stacks_text =
      Enum.map_join(day.stacks, " · ", fn s ->
        "#{s.label}: #{format_count(s.value)}#{unit}"
      end)

    "#{day.date_iso} · #{stacks_text}"
  end

  defp build_stacked_days(series) do
    dates =
      series
      |> Enum.flat_map(fn s -> Enum.map(s.data, & &1.date_iso) end)
      |> Enum.uniq()
      |> Enum.sort()

    for date_iso <- dates do
      stacks =
        for s <- series do
          %{
            label: s.label,
            color_class: s.color_class,
            value:
              s.data
              |> Enum.find_value(0, fn d -> if d.date_iso == date_iso, do: d.value end)
          }
        end

      %{date_iso: date_iso, stacks: stacks}
    end
  end

  defp seg_pct(_v, 0), do: 0.0
  defp seg_pct(v, _max) when v <= 0, do: 0.0
  defp seg_pct(v, max), do: v / max * 100.0

  @doc """
  Model × complexity success-rate matrix. Each row:
  `%{model, vendor, by_bucket: %{bucket => %{rate, n, mean_cost_usd}}}`.
  """
  attr :rows, :list, required: true
  attr :buckets, :list, default: ~w(trivial small medium large unknown)

  def success_matrix(assigns) do
    ~H"""
    <table class="success-matrix shift">
      <thead>
        <tr>
          <th>Model</th>
          <th :for={bucket <- @buckets}>{bucket}</th>
        </tr>
      </thead>
      <tbody>
        <tr :for={row <- @rows}>
          <td class="success-matrix__model">
            <span class={"vendor-tag vendor-tag--" <> Atom.to_string(row.vendor)}>
              {Atom.to_string(row.vendor)}
            </span>
            <code>{row.model}</code>
          </td>
          <td
            :for={bucket <- @buckets}
            class={"success-cell success-cell--" <> success_tone(row.by_bucket[bucket])}
          >
            {matrix_cell(row.by_bucket[bucket])}
          </td>
        </tr>
      </tbody>
    </table>
    """
  end

  defp matrix_cell(nil), do: Phoenix.HTML.raw("<span class=\"success-cell__empty\">—</span>")
  defp matrix_cell(%{n: 0}), do: Phoenix.HTML.raw("<span class=\"success-cell__empty\">—</span>")

  defp matrix_cell(%{rate: rate, n: n, reliable: false}) do
    Phoenix.HTML.raw(
      "<span class=\"success-cell__lown\">#{format_pct(rate)} <small>n=#{n} · low&nbsp;n</small></span>"
    )
  end

  defp matrix_cell(%{rate: rate, n: n}) do
    Phoenix.HTML.raw("<strong>#{format_pct(rate)}</strong> <small>n=#{n}</small>")
  end

  defp matrix_cell(_), do: Phoenix.HTML.raw("<span class=\"success-cell__empty\">—</span>")

  defp success_tone(nil), do: "muted"
  defp success_tone(%{n: 0}), do: "muted"
  defp success_tone(%{reliable: false}), do: "muted"
  defp success_tone(%{rate: r}) when r >= 0.5, do: "ok"
  defp success_tone(%{rate: r}) when r >= 0.25, do: "warn"
  defp success_tone(_), do: "fail"

  defp format_pct(rate) when is_number(rate) do
    "#{round(rate * 100)}%"
  end

  defp format_pct(_), do: "—"

  defp format_count(n) when is_integer(n) and n >= 1_000_000,
    do: "#{Float.round(n / 1_000_000, 1)}M"

  defp format_count(n) when is_integer(n) and n >= 1000, do: "#{Float.round(n / 1000, 1)}k"
  defp format_count(n) when is_integer(n), do: Integer.to_string(n)
  defp format_count(n) when is_float(n), do: format_count(round(n))
  defp format_count(_), do: "0"
end
