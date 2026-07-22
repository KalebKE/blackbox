defmodule BlackboxWeb.LedgerLive do
  @moduledoc """
  Ledger — pipeline cost and efficiency dashboard.

  Ported from skeleton-crew's `Crew.Web.LedgerLive`. Read-only over
  skeleton-crew's events.db. Because blackbox runs in a separate BEAM with no
  cross-process event feed, live refresh is a 10s poll rather than a PubSub
  subscription.

  See `docs/LEDGER_REDESIGN_PLAN.md` for the design document.
  """

  use BlackboxWeb, :live_view

  alias Blackbox.{Queries, IssueAttemptSummary}

  @lookback_options [
    {"All time", 3650},
    {"1 year", 365},
    {"6 months", 180},
    {"3 months", 90},
    {"1 month", 30},
    {"14 days", 14},
    {"7 days", 7}
  ]
  @default_lookback_days 14

  @impl true
  def mount(_params, _session, socket) do
    if connected?(socket) do
      # Blackbox reads a different BEAM's SQLite; there is no cross-process
      # event feed to subscribe to. Poll every 10s to refresh the read-only
      # views (replaces the crew build's Crew.PubSub "events" subscription).
      :timer.send_interval(10_000, :requery)
    end

    {:ok,
     socket
     |> assign(:page_title, "Ledger")
     |> assign(:current_page, :ledger)
     |> assign(:diagnostics_tab, "parity")
     |> assign(:lookback_options, @lookback_options)
     |> assign(:lookback_days, @default_lookback_days)
     |> assign(:lookback_label, lookback_label_for(@default_lookback_days))
     |> load_summary()}
  end

  defp lookback_label_for(days) do
    case Enum.find(@lookback_options, fn {_, d} -> d == days end) do
      {label, _} -> label
      _ -> "#{days} days"
    end
  end

  @impl true
  def handle_info(:requery, socket) do
    {:noreply, load_summary(socket)}
  end

  @impl true
  def handle_event("select_diag_tab", %{"tab" => tab}, socket) do
    {:noreply, assign(socket, :diagnostics_tab, tab)}
  end

  @impl true
  def handle_event("lookback_changed", %{"lookback_days" => raw}, socket) do
    days =
      case Integer.parse(to_string(raw)) do
        {n, _} -> n
        _ -> @default_lookback_days
      end

    allowed_days = Enum.map(@lookback_options, fn {_, d} -> d end)
    days = if days in allowed_days, do: days, else: @default_lookback_days

    {:noreply,
     socket
     |> assign(:lookback_days, days)
     |> assign(:lookback_label, lookback_label_for(days))
     |> load_summary()}
  end

  defp load_summary(socket) do
    days = Map.get(socket.assigns, :lookback_days, @default_lookback_days)

    summary = Queries.ledger_summary()

    codex =
      try do
        Blackbox.Usage.codex_alltime()
      rescue
        _ -> %{total_cost_usd_alltime: 0.0, total_tokens_alltime: 0}
      catch
        _, _ -> %{total_cost_usd_alltime: 0.0, total_tokens_alltime: 0}
      end

    throughput = Blackbox.StoryPoints.summary()
    sp_daily_window = Blackbox.StoryPoints.daily_breakdown(days)

    vendor_daily =
      try do
        Queries.vendor_daily_breakdown(days)
      rescue
        _ -> []
      catch
        _, _ -> []
      end

    meter =
      try do
        Blackbox.Usage.window(days)
      rescue
        _ -> empty_meter_window()
      catch
        _, _ -> empty_meter_window()
      end

    total_sp = sp_total_for_window(sp_daily_window)

    merges_window =
      Enum.reduce(sp_daily_window || [], 0, fn d, acc -> acc + (Map.get(d, :merges, 0) || 0) end)

    kpis_window = days

    socket
    |> assign(:summary, summary)
    |> assign(:codex_summary, codex)
    |> assign(:throughput, throughput)
    |> assign(:sp_daily_14, sp_daily_window)
    |> assign(:sp_daily_7, sp_daily_window)
    |> assign(:vendor_daily, vendor_daily)
    |> assign(:tokens_per_sp_window, per_sp(meter.pipeline.work, total_sp, 0))
    |> assign(:cost_per_sp_window, per_sp(meter.pipeline.cost, total_sp, 2))
    |> assign(:sp_per_hour_window, sp_per_hour_for_window(sp_daily_window, days))
    |> assign(:pipeline_spend_window, meter.pipeline.cost)
    |> assign(:cost_per_merge_window, per_sp(meter.pipeline.cost, merges_window, 2))
    |> assign(:pipeline_billable_window, meter.pipeline.billable)
    |> assign(:sp_total_window, total_sp)
    |> assign(:oversight_tokens_window, meter.admiral.billable)
    |> assign(:oversight_spend_window, meter.admiral.cost)
    |> assign(:total_tokens_window, meter.total.billable)
    |> assign(:total_spend_window, meter.total.cost)
    |> assign(:interactive_tokens_window, meter.interactive.billable)
    |> assign(:interactive_spend_window, meter.interactive.cost)
    |> assign(:pipeline_total_billable_window, meter.pipeline.billable + meter.admiral.billable)
    |> assign(:pipeline_total_spend_window, meter.pipeline.cost + meter.admiral.cost)
    |> assign(
      :pipeline_total_tokens_per_sp_window,
      per_sp(meter.pipeline.work + meter.admiral.work, total_sp, 0)
    )
    |> assign(
      :pipeline_total_cost_per_sp_window,
      per_sp(meter.pipeline.cost + meter.admiral.cost, total_sp, 2)
    )
    |> assign(
      :pipeline_total_cost_per_merge_window,
      per_sp(meter.pipeline.cost + meter.admiral.cost, merges_window, 2)
    )
    |> assign(:parity_sessions, build_parity_sessions(kpis_window))
    |> assign_safely(:failure_classes, fn -> Queries.failure_classes(days) end, [])
    |> assign_safely(:fleet_rework_rate, fn -> Queries.fleet_rework_rate(days) end, 0.0)
    |> assign_safely(:fleet_success_rate, fn -> fleet_success_rate(kpis_window) end, 0.0)
    |> assign_safely(:model_breakdown, fn -> Queries.model_breakdown(days) end, [])
    |> assign_safely(:vendor_coverage, fn -> Queries.vendor_coverage(days) end, [])
    |> assign_safely(
      :matrix_live,
      fn -> Queries.model_complexity_matrix([]) end,
      %{rows: [], since_iso: nil, until_iso: nil}
    )
    |> assign_safely(:matrix_history, fn -> historical_matrix() end, %{
      rows: [],
      since_iso: nil,
      until_iso: nil
    })
    |> assign_safely(
      :tokens_per_sp_matrix,
      fn -> Queries.tokens_per_sp_by_complexity([]) end,
      %{rows: [], since_iso: nil, until_iso: nil}
    )
    |> assign_safely(
      :cost_per_sp_matrix,
      fn -> Queries.cost_per_sp_by_complexity([]) end,
      %{rows: [], since_iso: nil, until_iso: nil}
    )
    |> assign_safely(:quality_by_model, fn -> Queries.quality_by_model(days) end, [])
    |> assign_safely(:rework_by_model, fn -> Queries.rework_rate_by_model(days) end, [])
    |> assign_safely(:claude_daily, fn -> Queries.claude_daily_tokens(days) end, [])
    |> assign_safely(:cluster_state_tiles, fn -> compute_cluster_state_tiles() end, [])
  end

  # ---------------------------------------------------------------
  # Cluster-state tile builder
  # ---------------------------------------------------------------

  defp compute_cluster_state_tiles do
    Queries.active_jobs()
    |> Enum.flat_map(fn job ->
      case {job[:repo_id], job[:github_issue]} do
        {repo, issue} when is_binary(repo) and is_integer(issue) -> [{repo, issue}]
        _ -> []
      end
    end)
    |> Enum.uniq()
    |> Enum.map(fn {repo, issue} -> {issue, repo, safe_state(issue, repo)} end)
    |> Enum.group_by(fn {_, _, s} -> s end)
    |> Enum.map(fn {state, rows} ->
      %{
        state: state,
        count: length(rows),
        issues: Enum.map(rows, fn {issue, repo, _} -> {repo, issue} end)
      }
    end)
    |> Enum.sort_by(fn %{state: s} -> cluster_state_priority(s) end)
  end

  defp safe_state(issue, repo) do
    IssueAttemptSummary.state(issue, repo)
  rescue
    _ -> :exploring
  catch
    _, _ -> :exploring
  end

  defp cluster_state_priority(:cluster_blocked), do: 0
  defp cluster_state_priority(:exhausted), do: 1
  defp cluster_state_priority(:escalating), do: 2
  defp cluster_state_priority(:exploring), do: 3
  defp cluster_state_priority(:cluster_succeeded), do: 4
  defp cluster_state_priority(_), do: 5

  defp cluster_state_tone(:exploring), do: :ok
  defp cluster_state_tone(:escalating), do: :info
  defp cluster_state_tone(:exhausted), do: :fail
  defp cluster_state_tone(:cluster_blocked), do: :warn
  defp cluster_state_tone(:cluster_succeeded), do: :muted
  defp cluster_state_tone(_), do: :muted

  defp cluster_state_label(s) when is_atom(s), do: Atom.to_string(s)
  defp cluster_state_label(_), do: "unknown"

  @query_budget_ms 8_000

  defp assign_safely(socket, key, fun, fallback) do
    task =
      Task.async(fn ->
        try do
          {:ok, fun.()}
        rescue
          _ -> :error
        catch
          _, _ -> :error
        end
      end)

    value =
      case Task.yield(task, @query_budget_ms) || Task.shutdown(task, :brutal_kill) do
        {:ok, {:ok, result}} ->
          result

        {:ok, :error} ->
          fallback

        _ ->
          require Logger

          Logger.warning(
            "ledger assign #{key} exceeded #{@query_budget_ms}ms budget — using fallback"
          )

          fallback
      end

    assign(socket, key, value)
  end

  defp build_parity_sessions(window) do
    Blackbox.AgentKPIs.success_rate(window, group_by: :agent)
    |> Enum.reduce(%{}, fn row, acc ->
      total = (row.success || 0) + (row.failure || 0) + (row.policy || 0)
      Map.put(acc, row.agent_type, total)
    end)
  rescue
    _ -> %{}
  end

  defp historical_matrix do
    anchor = Blackbox.Queries.tier_routing_anchor()

    {:ok, anchor_dt, _} = DateTime.from_iso8601(anchor)
    fourteen_before = DateTime.add(anchor_dt, -14 * 86_400, :second) |> DateTime.to_iso8601()

    Blackbox.Queries.model_complexity_matrix(
      since_iso: fourteen_before,
      until_iso: anchor
    )
  end

  defp fleet_success_rate(window) do
    rows = Blackbox.AgentKPIs.success_rate(window, group_by: :agent) || []
    succ = Enum.sum(Enum.map(rows, &(&1.success || 0)))
    fail = Enum.sum(Enum.map(rows, &(&1.failure || 0)))
    total = succ + fail

    if total > 0, do: Float.round(succ / total, 4), else: 0.0
  rescue
    _ -> 0.0
  end

  defp sp_per_hour_for_window(sp_daily, days)
       when is_list(sp_daily) and is_integer(days) and days > 0 do
    total_sp =
      Enum.reduce(sp_daily, 0.0, fn d, acc -> acc + (d.story_points || 0.0) end)

    hours = days * 24
    if hours > 0, do: Float.round(total_sp / hours, 3), else: 0.0
  rescue
    _ -> 0.0
  end

  defp sp_per_hour_for_window(_, _), do: 0.0

  defp sp_total_for_window(sp_daily),
    do: Enum.reduce(sp_daily || [], 0.0, fn d, acc -> acc + (d.story_points || 0.0) end)

  defp per_sp(_num, denom, _precision) when not is_number(denom) or denom <= 0, do: 0.0
  defp per_sp(num, denom, precision), do: Float.round(num / denom, precision)

  defp empty_meter_window do
    zero = %{billable: 0, work: 0, cache_read: 0, cost: 0.0}
    %{pipeline: zero, admiral: zero, interactive: zero, total: zero}
  end

  # ---------------------------------------------------------------
  # Render
  # ---------------------------------------------------------------

  @impl true
  def render(assigns) do
    ~H"""
    <form phx-change="lookback_changed" class="ledger-lookback">
      <label class="ledger-lookback__label">
        <span class="muted small">Lookback window:</span>
        <select name="lookback_days" class="ledger-lookback__select">
          <option
            :for={{label, days} <- @lookback_options}
            value={days}
            selected={days == @lookback_days}
          >
            {label}
          </option>
        </select>
        <span class="ledger-lookback__spinner" aria-hidden="true">⟳</span>
        <span class="ledger-lookback__spinner-text muted small">loading…</span>
      </label>
    </form>

    <.card title={"Pipeline — tokens, velocity & cost (#{@lookback_label})"}>
      <div class="hero-grid">
        <.hero_metric
          label={"Pipeline tokens (#{@lookback_label})"}
          value={format_count(@pipeline_billable_window)}
          tone={:info}
        />
        <.hero_metric
          label={"Pipeline spend (#{@lookback_label})"}
          value={"$#{format_money(@pipeline_spend_window)}"}
          tone={:info}
        />
        <.hero_metric
          label={"SP delivered (#{@lookback_label})"}
          value={format_count(round(@sp_total_window))}
          tone={:info}
        />
        <.hero_metric
          label={"Tokens / SP (work, #{@lookback_label})"}
          value={format_count(@tokens_per_sp_window)}
          tone={:info}
        />
        <.hero_metric
          label={"$ / SP (#{@lookback_label})"}
          value={"$#{format_money(@cost_per_sp_window)}"}
          tone={:info}
        />
        <.hero_metric
          label={"Cost / merge (#{@lookback_label})"}
          value={"$#{format_money(@cost_per_merge_window)}"}
          tone={cost_per_merge_tone(@cost_per_merge_window)}
        />
        <.hero_metric
          label={"SP / HR (#{@lookback_label})"}
          value={format_rate(@sp_per_hour_window)}
          tone={:info}
        />
        <.hero_metric
          label="SP / HR (1h)"
          value={format_rate(rate_in(@throughput, :last_1h, :sp_per_hour))}
          tone={:info}
        />
        <.hero_metric
          label="SP / HR (12h)"
          value={format_rate(rate_in(@throughput, :last_12h, :sp_per_hour))}
          tone={:info}
        />
        <.hero_metric
          label="SP / HR (24h)"
          value={format_rate(rate_in(@throughput, :last_24h, :sp_per_hour))}
          tone={:info}
        />
      </div>
    </.card>

    <.card title={"Interactive sessions — your usage (#{@lookback_label})"}>
      <div class="hero-grid">
        <.hero_metric
          label={"Interactive tokens (#{@lookback_label})"}
          value={format_count(@interactive_tokens_window)}
          tone={:info}
        />
        <.hero_metric
          label={"Interactive spend (#{@lookback_label})"}
          value={"$#{format_money(@interactive_spend_window)}"}
          tone={:info}
        />
      </div>
      <p class="muted small">
        Your own Claude/Codex sessions (cwd outside the pipeline worktrees /
        oversight agents). No story points, so no per-SP metrics.
      </p>
    </.card>

    <.card title={"Oversight — pipeline overhead (#{@lookback_label})"}>
      <div class="hero-grid">
        <.hero_metric
          label={"Oversight tokens (#{@lookback_label})"}
          value={format_count(@oversight_tokens_window)}
          tone={:info}
        />
        <.hero_metric
          label={"Oversight spend (#{@lookback_label})"}
          value={"$#{format_money(@oversight_spend_window)}"}
          tone={:info}
        />
      </div>
      <p class="muted small">
        The autonomous oversight loop — captain / patrol / coroner / admiral
        agents that run the pipeline but aren't attributable to a single work
        item. Kept separate so Pipeline $/SP reflects per-WI work only.
      </p>
    </.card>

    <.card title={"Pipeline total — incl. oversight overhead (#{@lookback_label})"}>
      <div class="hero-grid">
        <.hero_metric
          label={"Pipeline total tokens (#{@lookback_label})"}
          value={format_count(@pipeline_total_billable_window)}
          tone={:info}
        />
        <.hero_metric
          label={"Pipeline total spend (#{@lookback_label})"}
          value={"$#{format_money(@pipeline_total_spend_window)}"}
          tone={:info}
        />
        <.hero_metric
          label={"SP delivered (#{@lookback_label})"}
          value={format_count(round(@sp_total_window))}
          tone={:info}
        />
        <.hero_metric
          label={"Tokens / SP (work, #{@lookback_label})"}
          value={format_count(@pipeline_total_tokens_per_sp_window)}
          tone={:info}
        />
        <.hero_metric
          label={"$ / SP (#{@lookback_label})"}
          value={"$#{format_money(@pipeline_total_cost_per_sp_window)}"}
          tone={:info}
        />
        <.hero_metric
          label={"Cost / merge (#{@lookback_label})"}
          value={"$#{format_money(@pipeline_total_cost_per_merge_window)}"}
          tone={cost_per_merge_tone(@pipeline_total_cost_per_merge_window)}
        />
        <.hero_metric
          label={"SP / HR (#{@lookback_label})"}
          value={format_rate(@sp_per_hour_window)}
          tone={:info}
        />
        <.hero_metric
          label="SP / HR (1h)"
          value={format_rate(rate_in(@throughput, :last_1h, :sp_per_hour))}
          tone={:info}
        />
        <.hero_metric
          label="SP / HR (12h)"
          value={format_rate(rate_in(@throughput, :last_12h, :sp_per_hour))}
          tone={:info}
        />
        <.hero_metric
          label="SP / HR (24h)"
          value={format_rate(rate_in(@throughput, :last_24h, :sp_per_hour))}
          tone={:info}
        />
      </div>
      <p class="muted small">
        Pipeline per-WI work + the oversight loop — the all-in cost of the
        autonomous pipeline. $/SP and cost/merge here are fully loaded; the
        Pipeline card above isolates per-WI work only.
      </p>
    </.card>

    <.card title={"Total — pipeline + oversight + interactive (#{@lookback_label})"}>
      <div class="hero-grid">
        <.hero_metric
          label={"Total tokens (#{@lookback_label})"}
          value={format_count(@total_tokens_window)}
          tone={:info}
        />
        <.hero_metric
          label={"Total spend (#{@lookback_label})"}
          value={"$#{format_money(@total_spend_window)}"}
          tone={spend_tone(@total_spend_window)}
        />
      </div>
      <p class="muted small">
        Every Claude + Codex message (native meter). Equals Pipeline +
        Oversight + Interactive — the lanes reconcile exactly.
      </p>
    </.card>

    <.card title={"Top pipeline failure classes (#{@lookback_label})"}>
      <p :if={@failure_classes == []} class="muted">
        No coroner findings in the window — nothing failing.
      </p>
      <table :if={@failure_classes != []} class="success-matrix shift">
        <thead>
          <tr>
            <th>Failure class</th>
            <th class="num">Work items</th>
            <th class="num">Findings</th>
            <th class="num">Cost burned</th>
          </tr>
        </thead>
        <tbody>
          <tr :for={row <- @failure_classes}>
            <td>{row.classification}</td>
            <td class="num">{format_count(row.wis)}</td>
            <td class="num">{format_count(row.findings)}</td>
            <td class="num">{"$#{format_money(row.cost)}"}</td>
          </tr>
        </tbody>
      </table>
      <p class="muted small">
        The Coroner emits a finding for every failure but only deep-RCAs novel
        or not-yet-recurring classes (recurring known classes are deduped). A
        class recurring here that isn't shrinking is a fix worth making.
      </p>
    </.card>

    <div class="ledger-headline hero-grid">
      <.hero_metric
        label={"Prompt cache savings (#{@lookback_label})"}
        value={"$#{format_money(prompt_cache_savings_for_window(@summary, @lookback_days))}"}
        tone={:ok}
      />
      <.hero_metric
        label={"Fleet rework rate (#{@lookback_label})"}
        value={pct(@fleet_rework_rate)}
        tone={rework_tone(@fleet_rework_rate)}
      />
      <.hero_metric
        label={"Fleet success (#{@lookback_label})"}
        value={pct(@fleet_success_rate)}
        tone={success_tone(@fleet_success_rate)}
      />
    </div>

    <.card title="Cluster state — active issues">
      <p :if={@cluster_state_tiles == []} class="muted">
        No active issue clusters.
      </p>
      <div :if={@cluster_state_tiles != []} class="cluster-state-grid">
        <div
          :for={tile <- @cluster_state_tiles}
          class={"cluster-state-row cluster-state-row--" <> Atom.to_string(tile.state)}
        >
          <.pill tone={cluster_state_tone(tile.state)} class="cluster-state-tile">
            {tile.count} {cluster_state_label(tile.state)}
          </.pill>
          <span class="cluster-state-issues muted small">
            <span :for={{repo, issue} <- Enum.take(tile.issues, 8)} class="cluster-state-issue">
              {repo}#{issue}
            </span>
            <span :if={length(tile.issues) > 8} class="muted">
              +{length(tile.issues) - 8} more
            </span>
          </span>
        </div>
      </div>
    </.card>

    <.card title={"All time — RTK + meter" <> all_time_range_label(@summary, @codex_summary)}>
      <div class="hero-grid">
        <.hero_metric
          label="Claude spend (RTK)"
          value={"$#{format_money(alltime_claude_cost(@summary))}"}
          tone={:info}
        />
        <.hero_metric
          label="Claude tokens (RTK)"
          value={format_count(alltime_claude_tokens(@summary))}
          tone={:info}
        />
        <.hero_metric
          label="Prompt cache savings"
          value={"$#{format_money(alltime_prompt_cache_savings(@summary))}"}
          tone={:ok}
        />
        <.hero_metric
          label="Codex spend (meter)"
          value={"$#{format_money(alltime_codex_cost(@codex_summary))}"}
          tone={:info}
        />
        <.hero_metric
          label="Codex tokens (meter)"
          value={format_count(alltime_codex_tokens(@codex_summary))}
          tone={:info}
        />
        <.hero_metric
          label="Total all-time"
          value={"$#{format_money(alltime_total_cost(@summary, @codex_summary))}"}
          tone={spend_tone(alltime_total_cost(@summary, @codex_summary))}
        />
      </div>
    </.card>

    <.card title={"Vendor split — Claude vs Codex (#{@lookback_label})"}>
      <div class="vendor-split">
        <div class="vendor-split__totals">
          <.metric
            label={"Claude tokens (#{@lookback_label})"}
            value={format_count(sum_claude_tokens(@vendor_daily))}
          />
          <.metric
            label={"Claude cost (#{@lookback_label})"}
            value={"$#{format_money(sum_claude_cost(@vendor_daily))}"}
          />
          <.metric
            label={"Codex tokens (#{@lookback_label})"}
            value={format_count(sum_codex_tokens(@vendor_daily))}
          />
          <.metric
            label={"Codex cost (#{@lookback_label})"}
            value={"$#{format_money(sum_codex_cost(@vendor_daily))}"}
          />
        </div>
        <.stacked_bar_daily
          series={vendor_token_series(@vendor_daily)}
          unit=" tok"
          height_px={180}
          with_axes={true}
        />
      </div>
    </.card>

    <.card title={"Claude usage — #{@lookback_label}"}>
      <div class="vendor-split">
        <div class="vendor-split__totals">
          <.metric
            label={"Billable tokens (#{@lookback_label})"}
            value={format_count(claude_billable(@summary, @lookback_days))}
          />
          <.metric
            label={"Cost (#{@lookback_label})"}
            value={"$#{format_money(claude_cost(@summary, @lookback_days))}"}
          />
          <.metric
            label="Cached (prompt cache)"
            value={"#{format_count(claude_cached(@summary, @lookback_days))} · #{pct(ratio(claude_cached(@summary, @lookback_days), claude_billable(@summary, @lookback_days)))} of billable"}
          />
          <.metric
            label="RTK saved (real, capped)"
            value={"#{format_count(rtk_real_saved(@summary, @lookback_days))} · #{pct(ratio(rtk_real_saved(@summary, @lookback_days), claude_billable(@summary, @lookback_days)))} of billable · ≈$#{format_money(rtk_saved_usd(@summary, @lookback_days))}"}
          />
        </div>

        <p
          :if={match?({:diverge, _}, billable_crosscheck(@summary, @lookback_days))}
          class="muted small"
        >
          <%= case billable_crosscheck(@summary, @lookback_days) do %>
            <% {:diverge, ts} -> %>
              ⚠ source mismatch: ccusage sums to {format_count(
                claude_billable(@summary, @lookback_days)
              )} billable, but tokscale reports {format_count(ts)} for the window — numbers above use the
              ccusage daily spine.
            <% _ -> %>
          <% end %>
        </p>
        <p :if={@summary.ccusage_daily_state not in [:available, :unknown]} class="muted small">
          ccusage usage unavailable ({@summary.ccusage_daily_state}) — chart/totals may be empty.
        </p>

        <.stacked_bar_daily
          series={claude_usage_series(@summary, @lookback_days)}
          unit=" tok"
          height_px={180}
          with_axes={true}
        />
        <p class="muted small">
          Green = Claude prompt-cache reads (served from cache at ~0.1× price), not RTK savings.
        </p>
      </div>
    </.card>

    <.card title={"Token usage — every model (#{@lookback_label})"}>
      <p :if={@vendor_coverage != []} class="muted small">
        Cost-tracking coverage (tracked ÷ started sessions):
        <span :for={cov <- @vendor_coverage} class="coverage-chip">
          <strong>{Atom.to_string(cov.vendor)}</strong>
          <span class={if cov.coverage < 0.8, do: "coverage-low", else: "coverage-ok"}>
            {pct(cov.coverage)}
          </span>
          <small>({cov.tracked_sessions}/{cov.started_sessions})</small>
        </span>
        — a vendor below ~80% is <em>under-counted</em>
        (cost/tokens are a lower
        bound, not a true total); cross-vendor cost comparisons are unsafe there.
      </p>
      <p :if={@model_breakdown == []} class="muted">No cost-synced events in the selected window.</p>
      <table :if={@model_breakdown != []} class="shift">
        <thead>
          <tr>
            <th>Model</th>
            <th>Vendor</th>
            <th class="num">Sessions</th>
            <th class="num">Tokens (in / out / cache)</th>
            <th class="num">Cost (all nodes)</th>
            <th class="num">Impl WIs</th>
            <th class="num">Merges (impl)</th>
            <th class="num">Merge rate (impl)</th>
            <th class="num">$ / merge (impl)</th>
          </tr>
        </thead>
        <tbody>
          <tr :for={row <- @model_breakdown}>
            <td><code>{row.model}</code></td>
            <td>
              <span class={"vendor-tag vendor-tag--" <> Atom.to_string(row.vendor)}>
                {Atom.to_string(row.vendor)}
              </span>
            </td>
            <td class="num">{row.sessions}</td>
            <td class="num">
              {format_count(row.input_tokens)} / {format_count(row.output_tokens)} / {format_count(
                row.cache_read_tokens
              )}
            </td>
            <td class="num">${format_money(row.total_cost_usd)}</td>
            <td class="num">{row.impl_wis}</td>
            <td class="num">{row.merges}</td>
            <td class="num">
              <.pill tone={pass_tone(row.merge_rate)}>{pct(row.merge_rate)}</.pill>
            </td>
            <td class="num">{cost_per_merge_cell(row.cost_per_merge)}</td>
          </tr>
        </tbody>
      </table>
    </.card>

    <.card title="Model × complexity success rate">
      <div class="data-confidence">
        ⚠️ <strong>Not yet tune-ready.</strong>
        Cells below n={Blackbox.Queries.matrix_min_reliable_n()} are greyed as
        low-sample noise. Codex is usable full-window; Claude only post-2026-05-09.
      </div>
      <p class="muted small">
        Rows: every model that ran <strong>implementing</strong> in the
        window. Cols: complexity (trivial = xs, small = s, medium = m,
        large = l/xl). Cell = success rate with sample size <em>n=N</em>.
        Success = <code>outcome=merged</code>.
      </p>
      <p class="muted small">
        R30 PR1 (<code>{format_anchor(Blackbox.Queries.tier_routing_anchor())}</code>)
        removed cheap arms from m+ pools. Left = the bug. Right = the fix in effect.
      </p>
      <div class="matrix-comparison">
        <div class="matrix-comparison__col">
          <h3 class="matrix-comparison__heading">
            Pre-fix · 14d through {format_anchor(@matrix_history.until_iso)}
          </h3>
          <p :if={@matrix_history.rows == []} class="muted">No data.</p>
          <.success_matrix :if={@matrix_history.rows != []} rows={@matrix_history.rows} />
        </div>
        <div class="matrix-comparison__col">
          <h3 class="matrix-comparison__heading">
            Post-fix · since {format_anchor(@matrix_live.since_iso)}
          </h3>
          <p :if={@matrix_live.rows == []} class="muted">
            No implementing sessions since the fix yet.
          </p>
          <.success_matrix :if={@matrix_live.rows != []} rows={@matrix_live.rows} />
        </div>
      </div>
    </.card>

    <.card title="Tokens / story point — by model × complexity">
      <p class="muted small">
        Implementing-node tokens (in+out, deduped) ÷ story points, over
        merged WIs. Lower is more efficient — the cheapest-capable-model
        signal.
      </p>
      <p :if={@tokens_per_sp_matrix.rows == []} class="muted">
        No merged WIs with story points in the window.
      </p>
      <table :if={@tokens_per_sp_matrix.rows != []} class="success-matrix shift">
        <thead>
          <tr>
            <th>Model</th>
            <th :for={b <- ~w(trivial small medium large unknown)}>{b}</th>
          </tr>
        </thead>
        <tbody>
          <tr :for={row <- @tokens_per_sp_matrix.rows}>
            <td class="success-matrix__model">
              <span class={"vendor-tag vendor-tag--" <> Atom.to_string(row.vendor)}>
                {Atom.to_string(row.vendor)}
              </span>
              <code>{row.model}</code>
            </td>
            <td :for={b <- ~w(trivial small medium large unknown)} class="num">
              {tokens_per_sp_cell(row.by_bucket[b])}
            </td>
          </tr>
        </tbody>
      </table>
    </.card>

    <.card title="$ / story point — by model × complexity">
      <p class="muted small">
        Implementing-node cost (USD, deduped) ÷ story points, over merged WIs.
        The cost-efficiency twin of tokens/SP — folds in caching, RTK savings,
        and per-model pricing. Lower is better.
      </p>
      <p :if={@cost_per_sp_matrix.rows == []} class="muted">
        No merged WIs with story points in the window.
      </p>
      <table :if={@cost_per_sp_matrix.rows != []} class="success-matrix shift">
        <thead>
          <tr>
            <th>Model</th>
            <th :for={b <- ~w(trivial small medium large unknown)}>{b}</th>
          </tr>
        </thead>
        <tbody>
          <tr :for={row <- @cost_per_sp_matrix.rows}>
            <td class="success-matrix__model">
              <span class={"vendor-tag vendor-tag--" <> Atom.to_string(row.vendor)}>
                {Atom.to_string(row.vendor)}
              </span>
              <code>{row.model}</code>
            </td>
            <td :for={b <- ~w(trivial small medium large unknown)} class="num">
              {cost_per_sp_cell(row.by_bucket[b])}
            </td>
          </tr>
        </tbody>
      </table>
    </.card>

    <.card title={"Quality proxy — review & CI pass rate per model (#{@lookback_label})"}>
      <p class="muted small">
        Selection-biased: only WIs that reached review/CI get scored, and
        this measures "passed the pipeline's own gate," not ground-truth
        correctness.
      </p>
      <p :if={@quality_by_model == []} class="muted">No review/CI signals in the window.</p>
      <table :if={@quality_by_model != []} class="shift">
        <thead>
          <tr>
            <th>Model</th>
            <th>Vendor</th>
            <th class="num">Review pass</th>
            <th class="num">Review (pass/fail)</th>
            <th class="num">CI pass</th>
            <th class="num">CI (pass/fail)</th>
          </tr>
        </thead>
        <tbody>
          <tr :for={row <- @quality_by_model}>
            <td><code>{row.model}</code></td>
            <td>
              <span class={"vendor-tag vendor-tag--" <> Atom.to_string(row.vendor)}>
                {Atom.to_string(row.vendor)}
              </span>
            </td>
            <td class="num">{rate_cell(row.review_pass_rate)}</td>
            <td class="num">{row.review_pass}/{row.review_fail}</td>
            <td class="num">{rate_cell(row.ci_pass_rate)}</td>
            <td class="num">{row.ci_pass}/{row.ci_fail}</td>
          </tr>
        </tbody>
      </table>
    </.card>

    <.card title={"Rework rate per model (#{@lookback_label})"}>
      <p class="muted small">
        Rework = sessions where either <code>force_approved</code> fired
        OR <code>local_review</code> ran 3+ cycles.
      </p>
      <p :if={@rework_by_model == []} class="muted">No rework data in the selected window yet.</p>
      <table :if={@rework_by_model != []} class="shift">
        <thead>
          <tr>
            <th>Model</th>
            <th class="num">Sessions</th>
            <th class="num">Force-approves</th>
            <th class="num">Cycles ≥3</th>
            <th>Rework rate</th>
          </tr>
        </thead>
        <tbody>
          <tr :for={row <- @rework_by_model}>
            <td><code>{row.model}</code></td>
            <td class="num">{row.sessions}</td>
            <td class="num">{row.force_approves}</td>
            <td class="num">{row.cycles_3_plus}</td>
            <td>
              <.pill tone={rework_tone(row.rework_rate)}>{pct(row.rework_rate)}</.pill>
            </td>
          </tr>
        </tbody>
      </table>
    </.card>

    <.card title="Throughput">
      <div class="hero-grid">
        <.metric label="Peak SP day" value={peak_sp_label(@sp_daily_14)} />
      </div>
      <div :if={@sp_daily_14 != []} class="throughput-charts">
        <div class="throughput-chart">
          <p class="muted small">story points / day ({@lookback_label})</p>
          <.stacked_bar_daily
            series={sp_daily_series(@sp_daily_14)}
            unit=" SP"
            height_px={100}
          />
        </div>
        <div class="throughput-chart">
          <p class="muted small">merges / day ({@lookback_label})</p>
          <.stacked_bar_daily
            series={merges_daily_series(@sp_daily_14)}
            unit=" merges"
            height_px={100}
          />
        </div>
      </div>
    </.card>

    <.card title={"RTK token savings — real (#{@lookback_label})"}>
      <div class="hero-grid">
        <.metric
          label={"#{@lookback_label} savings (tokens)"}
          value={format_count(rtk_real_saved(@summary, @lookback_days))}
        />
        <.metric
          label={"#{@lookback_label} savings ($)"}
          value={"$#{format_money(rtk_saved_usd(@summary, @lookback_days))}"}
        />
      </div>
      <p class="muted small">
        RTK's actual tool-output filtering — tokens that never reached the model
        — from rtk's <code>history.db</code>, capped at 1M/command. This is RTK
        savings; the prompt-cache figures above are Anthropic's cache discount.
      </p>
    </.card>

    <details class="diagnostics-appendix">
      <summary><strong>Diagnostics</strong> (provider parity, per-repo, per-node, gaps)</summary>
      <div class="diag-tabs">
        <button
          :for={tab <- ~w(parity per_repo per_node)}
          phx-click="select_diag_tab"
          phx-value-tab={tab}
          class={diag_tab_class(@diagnostics_tab, tab)}
        >
          {humanize_tab(tab)}
        </button>
      </div>

      <%= case @diagnostics_tab do %>
        <% "parity" -> %>
          <table class="shift">
            <thead>
              <tr>
                <th>Agent</th>
                <th class="num">Sessions ({@lookback_label})</th>
                <th class="num">Top model</th>
              </tr>
            </thead>
            <tbody>
              <tr :for={{agent_type, sessions} <- Enum.sort_by(@parity_sessions, fn {_, n} -> -n end)}>
                <td><code>{agent_type}</code></td>
                <td class="num">{sessions}</td>
                <td class="num">{top_model_for_agent(@model_breakdown, agent_type)}</td>
              </tr>
            </tbody>
          </table>
        <% "per_repo" -> %>
          <table class="shift">
            <thead>
              <tr>
                <th>Repo</th>
                <th class="num">Sessions</th>
                <th class="num">Cost</th>
              </tr>
            </thead>
            <tbody>
              <tr :for={row <- per_repo_rows(@summary)}>
                <td><code>{row.repo_id}</code></td>
                <td class="num">{Map.get(row, :sessions, Map.get(row, :count, 0))}</td>
                <td class="num">${format_money(row.total_cost_usd)}</td>
              </tr>
            </tbody>
          </table>
        <% "per_node" -> %>
          <table class="shift">
            <thead>
              <tr>
                <th>Node</th>
                <th class="num">Executions</th>
                <th class="num">Cost</th>
                <th class="num">Pass rate</th>
              </tr>
            </thead>
            <tbody>
              <tr :for={row <- per_node_rows(@summary)}>
                <td><code>{row.node_id}</code></td>
                <td class="num">{Map.get(row, :count, Map.get(row, :executions, 0))}</td>
                <td class="num">${format_money(row.total_cost_usd)}</td>
                <td class="num">
                  <.pill tone={pass_tone(Map.get(row, :pass_rate, 0.0))}>
                    {pct(Map.get(row, :pass_rate, 0.0))}
                  </.pill>
                </td>
              </tr>
            </tbody>
          </table>
      <% end %>
    </details>
    """
  end

  # ---------------------------------------------------------------
  # Render helpers
  # ---------------------------------------------------------------

  defp prompt_cache_savings_for_window(%{daily_spend: daily} = summary, days)
       when is_list(daily) do
    slice = daily |> Enum.take(-days)

    if slice == [] do
      Map.get(summary, :cache_savings_usd, 0.0)
    else
      Enum.reduce(slice, 0.0, fn d, acc -> acc + (d[:savings_usd] || 0.0) end)
    end
  end

  defp prompt_cache_savings_for_window(%{cache_savings_usd: v}, _days) when is_number(v), do: v
  defp prompt_cache_savings_for_window(_, _days), do: 0.0

  defp alltime_claude_cost(%{total_cost_usd: v}) when is_number(v), do: v
  defp alltime_claude_cost(_), do: 0.0

  defp alltime_claude_tokens(summary) when is_map(summary) do
    (Map.get(summary, :total_input_tokens, 0) || 0) +
      (Map.get(summary, :total_output_tokens, 0) || 0) +
      (Map.get(summary, :total_cache_read_tokens, 0) || 0)
  end

  defp alltime_claude_tokens(_), do: 0

  defp alltime_prompt_cache_savings(%{cache_savings_usd: v}) when is_number(v), do: v
  defp alltime_prompt_cache_savings(_), do: 0.0

  defp alltime_codex_cost(%{total_cost_usd_alltime: v}) when is_number(v), do: v
  defp alltime_codex_cost(%{total_cost_usd_7d: v}) when is_number(v), do: v
  defp alltime_codex_cost(_), do: 0.0

  defp alltime_codex_tokens(%{total_tokens_alltime: n}) when is_integer(n), do: n
  defp alltime_codex_tokens(%{total_tokens_7d: n}) when is_integer(n), do: n
  defp alltime_codex_tokens(_), do: 0

  defp alltime_total_cost(summary, codex) do
    alltime_claude_cost(summary) + alltime_codex_cost(codex)
  end

  defp all_time_range_label(summary, codex) do
    rtk_days = (summary && summary[:daily_spend]) || []
    rtk_first = rtk_days |> List.first() |> get_date_field()
    rtk_last = rtk_days |> List.last() |> get_date_field()

    codex_first = codex && codex[:first_seen_date]
    codex_last = codex && codex[:last_seen_date]

    first = earliest_date([rtk_first, codex_first])
    last = latest_date([rtk_last, codex_last])

    days = length(rtk_days) + ((codex && codex[:days_seen]) || 0)

    cond do
      first && last && days > 0 -> " — #{first} → #{last}"
      true -> ""
    end
  end

  defp get_date_field(nil), do: nil
  defp get_date_field(%{date: d}) when is_binary(d) and d != "", do: d
  defp get_date_field(_), do: nil

  defp earliest_date(dates) do
    dates
    |> Enum.filter(&is_binary/1)
    |> Enum.sort()
    |> List.first()
  end

  defp latest_date(dates) do
    dates
    |> Enum.filter(&is_binary/1)
    |> Enum.sort()
    |> List.last()
  end

  defp spend_tone(v) when v > 500, do: :warn
  defp spend_tone(v) when v > 1000, do: :fail
  defp spend_tone(_), do: :info

  defp cost_per_merge_tone(v) when v > 20, do: :fail
  defp cost_per_merge_tone(v) when v > 10, do: :warn
  defp cost_per_merge_tone(_), do: :ok

  defp rework_tone(r) when is_number(r) and r >= 0.5, do: :fail
  defp rework_tone(r) when is_number(r) and r >= 0.3, do: :warn
  defp rework_tone(_), do: :ok

  defp success_tone(r) when is_number(r) and r >= 0.5, do: :ok
  defp success_tone(r) when is_number(r) and r >= 0.3, do: :warn
  defp success_tone(_), do: :fail

  defp pass_tone(r) when is_number(r) and r >= 0.5, do: :ok
  defp pass_tone(r) when is_number(r) and r >= 0.25, do: :warn
  defp pass_tone(_), do: :fail

  defp pct(rate) when is_number(rate), do: "#{round(rate * 100)}%"
  defp pct(_), do: "—"

  defp format_money(n) when is_number(n), do: :erlang.float_to_binary(n * 1.0, decimals: 2)
  defp format_money(_), do: "0.00"

  defp format_count(n) when is_integer(n) and n >= 1_000_000,
    do: "#{Float.round(n / 1_000_000, 1)}M"

  defp format_count(n) when is_integer(n) and n >= 1000, do: "#{Float.round(n / 1000, 1)}k"
  defp format_count(n) when is_integer(n), do: Integer.to_string(n)
  defp format_count(n) when is_float(n), do: format_count(round(n))
  defp format_count(_), do: "0"

  defp format_rate(n) when is_number(n), do: :erlang.float_to_binary(n * 1.0, decimals: 2)
  defp format_rate(_), do: "—"

  defp cost_per_merge_cell(nil), do: "—"
  defp cost_per_merge_cell(v) when is_number(v), do: "$#{format_money(v)}"
  defp cost_per_merge_cell(_), do: "—"

  defp tokens_per_sp_cell(%{n: 0}),
    do: Phoenix.HTML.raw("<span class=\"success-cell__empty\">—</span>")

  defp tokens_per_sp_cell(%{tokens_per_sp: tps, n: n}) when is_number(tps) and tps > 0 do
    lown = if n < 5, do: " <small>· low&nbsp;n</small>", else: ""
    cls = if n < 5, do: "success-cell__lown", else: ""

    Phoenix.HTML.raw(
      "<span class=\"#{cls}\">#{format_count(tps)} <small>n=#{n}</small>#{lown}</span>"
    )
  end

  defp tokens_per_sp_cell(_), do: Phoenix.HTML.raw("<span class=\"success-cell__empty\">—</span>")

  defp cost_per_sp_cell(%{n: 0}),
    do: Phoenix.HTML.raw("<span class=\"success-cell__empty\">—</span>")

  defp cost_per_sp_cell(%{cost_per_sp: cps, n: n}) when is_number(cps) and cps > 0 do
    lown = if n < 5, do: " <small>· low&nbsp;n</small>", else: ""
    cls = if n < 5, do: "success-cell__lown", else: ""
    dollars = :erlang.float_to_binary(cps * 1.0, decimals: 2)
    Phoenix.HTML.raw("<span class=\"#{cls}\">$#{dollars}/SP <small>n=#{n}</small>#{lown}</span>")
  end

  defp cost_per_sp_cell(_), do: Phoenix.HTML.raw("<span class=\"success-cell__empty\">—</span>")

  defp rate_cell(nil), do: "—"
  defp rate_cell(r) when is_number(r), do: pct(r)

  defp rate_in(throughput, window, key) do
    Map.get(throughput || %{}, window, %{})
    |> Map.get(key, 0.0)
  end

  defp sum_claude_tokens(daily), do: Enum.sum(Enum.map(daily || [], & &1.claude_tokens))
  defp sum_claude_cost(daily), do: Enum.sum(Enum.map(daily || [], & &1.claude_cost_usd))
  defp sum_codex_tokens(daily), do: Enum.sum(Enum.map(daily || [], & &1.codex_tokens))
  defp sum_codex_cost(daily), do: Enum.sum(Enum.map(daily || [], & &1.codex_cost_usd))

  defp usage_window(list, days), do: Enum.take(list || [], -days)

  defp sum_field(list, days, key),
    do: usage_window(list, days) |> Enum.reduce(0, &(&2 + (Map.get(&1, key, 0) || 0)))

  defp claude_billable(%{claude_daily: d}, days), do: sum_field(d, days, :billable_tokens)
  defp claude_billable(_, _), do: 0

  defp claude_cached(%{claude_daily: d}, days), do: sum_field(d, days, :cache_read_tokens)
  defp claude_cached(_, _), do: 0

  defp claude_cost(%{claude_daily: d}, days) when is_list(d),
    do: usage_window(d, days) |> Enum.reduce(0.0, &(&2 + (Map.get(&1, :cost_usd, 0.0) || 0.0)))

  defp claude_cost(_, _), do: 0.0

  defp rtk_real_saved(%{rtk_saved_daily: d}, days), do: sum_field(d, days, :saved_tokens)
  defp rtk_real_saved(_, _), do: 0

  defp input_equiv_rate(%{claude_daily: d} = s, days) when is_list(d) do
    denom =
      usage_window(d, days)
      |> Enum.reduce(0.0, fn day, acc ->
        acc + (Map.get(day, :input_tokens, 0) || 0) + (Map.get(day, :output_tokens, 0) || 0) +
          (Map.get(day, :cache_creation_tokens, 0) || 0) +
          (Map.get(day, :cache_read_tokens, 0) || 0) * 0.1
      end)

    if denom > 0.0, do: claude_cost(s, days) / denom, else: 0.0
  end

  defp input_equiv_rate(_, _), do: 0.0

  defp rtk_saved_usd(s, days), do: rtk_real_saved(s, days) * input_equiv_rate(s, days)

  defp ratio(_part, 0), do: 0.0
  defp ratio(_part, +0.0), do: 0.0
  defp ratio(part, whole), do: part / whole

  defp billable_crosscheck(%{tokscale_totals: %{billable_tokens: ts}} = s, days)
       when is_integer(ts) do
    cc = claude_billable(s, days)

    cond do
      cc == 0 or ts == 0 -> :ok
      abs(cc - ts) / max(cc, ts) > 0.05 -> {:diverge, ts}
      true -> :ok
    end
  end

  defp billable_crosscheck(_, _), do: :ok

  defp claude_usage_series(%{claude_daily: d}, days) when is_list(d) do
    w = usage_window(d, days)

    [
      %{
        label: "Billable",
        color_class: "claude",
        data: Enum.map(w, &%{date_iso: &1.date, value: &1.billable_tokens})
      },
      %{
        label: "Cached",
        color_class: "rtk",
        data: Enum.map(w, &%{date_iso: &1.date, value: &1.cache_read_tokens})
      }
    ]
  end

  defp claude_usage_series(_, _), do: []

  defp vendor_token_series(daily) do
    [
      %{
        label: "Claude",
        color_class: "claude",
        data:
          Enum.map(daily || [], fn d ->
            %{date_iso: d.date_iso, value: d.claude_tokens}
          end)
      },
      %{
        label: "Codex",
        color_class: "codex",
        data:
          Enum.map(daily || [], fn d ->
            %{date_iso: d.date_iso, value: d.codex_tokens}
          end)
      }
    ]
  end

  defp sp_daily_series(sp_daily) do
    [
      %{
        label: "story points",
        color_class: "claude",
        data:
          Enum.map(sp_daily || [], fn d ->
            %{date_iso: d.date_iso, value: round(d.story_points || 0)}
          end)
      }
    ]
  end

  defp merges_daily_series(sp_daily) do
    [
      %{
        label: "merges",
        color_class: "codex",
        data:
          Enum.map(sp_daily || [], fn d ->
            %{date_iso: d.date_iso, value: d.merges || 0}
          end)
      }
    ]
  end

  defp peak_sp_label([]), do: "—"
  defp peak_sp_label(nil), do: "—"

  defp peak_sp_label(sp_daily) do
    case Enum.max_by(sp_daily, & &1.story_points, fn -> nil end) do
      nil ->
        "—"

      %{story_points: sp, date_iso: date} when sp > 0 ->
        "#{round(sp)} (#{format_short_date(date)})"

      _ ->
        "—"
    end
  end

  defp format_short_date(iso) when is_binary(iso) do
    case Date.from_iso8601(iso) do
      {:ok, date} -> "#{Calendar.strftime(date, "%b %-d")}"
      _ -> iso
    end
  end

  defp format_short_date(_), do: ""

  defp format_anchor(nil), do: "—"

  defp format_anchor(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} ->
        local = DateTime.shift_zone!(dt, "Etc/UTC")
        "#{Calendar.strftime(local, "%Y-%m-%d %H:%M UTC")}"

      _ ->
        iso
    end
  end

  defp diag_tab_class(active, tab) when active == tab,
    do: "diag-tab diag-tab--active"

  defp diag_tab_class(_, _), do: "diag-tab"

  defp humanize_tab("parity"), do: "Provider parity"
  defp humanize_tab("per_repo"), do: "Per repo"
  defp humanize_tab("per_node"), do: "Per node"
  defp humanize_tab(t), do: t

  defp top_model_for_agent(model_breakdown, agent_type) do
    vendor =
      cond do
        String.contains?(agent_type, "claude") -> :claude
        String.contains?(agent_type, "codex") -> :codex
        true -> :unknown
      end

    case Enum.filter(model_breakdown, &(&1.vendor == vendor)) do
      [] ->
        "—"

      list ->
        list |> Enum.max_by(& &1.total_cost_usd, fn -> %{model: "—"} end) |> Map.get(:model)
    end
  end

  defp per_repo_rows(%{by_repo: rows}) when is_list(rows), do: rows
  defp per_repo_rows(_), do: []

  defp per_node_rows(%{by_node: rows}) when is_list(rows), do: rows
  defp per_node_rows(_), do: []
end
