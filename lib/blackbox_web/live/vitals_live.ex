defmodule BlackboxWeb.VitalsLive do
  @moduledoc """
  Health view. Surfaces behavioral signals from `quality_metrics_json` on
  closed `node_executions` rows — reasoning loops, "simplest" frequency,
  edits-without-prior-read — plus per-node failure rates.

  Ported from skeleton-crew's `Crew.Web.VitalsLive`. Read-only over the crew
  events.db. Blackbox runs in a separate BEAM, so:

    * live refresh is a 10s poll (no cross-process PubSub feed);
    * `Watch.Commander` / `RateLimitTracker` live-process reads become static
      empty defaults (that data lives only in the crew BEAM);
    * the kill / acknowledge write actions are REMOVED — blackbox never writes
      the events.db or emits events.
  """

  use BlackboxWeb, :live_view

  alias Blackbox.Queries

  @empty_commander %{
    total_repos: 0,
    total_alerts: 0,
    repos: %{},
    by_severity: %{},
    by_category: %{}
  }

  @impl true
  def mount(_params, _session, socket) do
    if connected?(socket) do
      # Blackbox reads a different BEAM's SQLite — poll to refresh (replaces the
      # crew build's Crew.PubSub "events" + Watch.Commander subscriptions).
      :timer.send_interval(10_000, :requery)
    end

    {:ok,
     socket
     |> assign(:page_title, "Vitals")
     |> assign(:current_page, :vitals)
     # Watch.Commander lives only in the crew BEAM; blackbox shows an empty
     # roll-up (the pipeline's live alert state isn't in the events.db).
     |> assign(:commander, @empty_commander)
     |> load_summary()}
  end

  @impl true
  def handle_info(:requery, socket) do
    {:noreply, load_summary(socket)}
  end

  defp load_summary(socket) do
    socket
    |> assign(:summary, Queries.vitals_summary())
    # RateLimitTracker is a crew-BEAM live process; no sample available here.
    |> assign(:rate_limit, nil)
    |> assign(:pr_guardian, Queries.pr_guardian_stats())
    |> assign(:decomposition, Queries.decomposition_stats())
    |> assign(:event_store, Queries.event_store_stats())
    |> assign(:stuck_wis, safe_stuck_wis())
    |> assign(:stuck_human_required, safe_stuck_human_required())
    |> assign(:routing_validity, safe_routing_validity())
    |> assign(:stage_distribution, safe_stage_distribution())
  end

  defp safe_stuck_wis do
    Queries.stuck_wis(threshold_secs: 600, alert_window_secs: 3600)
  rescue
    _ -> []
  end

  defp safe_stuck_human_required do
    Queries.stuck_human_required_lineage()
  rescue
    _ -> []
  end

  defp format_age_secs(s) when is_integer(s) and s >= 0 do
    cond do
      s < 60 -> "#{s}s"
      s < 3600 -> "#{div(s, 60)}m"
      s < 86_400 -> "#{div(s, 3600)}h"
      true -> "#{div(s, 86_400)}d #{div(rem(s, 86_400), 3600)}h"
    end
  end

  defp format_age_secs(_), do: "?"

  defp safe_routing_validity do
    Queries.routing_validity(within_secs: 300)
  rescue
    _ -> []
  end

  defp safe_stage_distribution do
    Queries.stage_distribution(limit: 12)
  rescue
    _ -> []
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.card title="Stuck work items">
      <p class="lede">
        WIs at non-terminal nodes >10 min, with patrol_alerts in the last hour.
        (Read-only view — kill actions live in the operator control plane.)
      </p>
      <%= if @stuck_wis == [] do %>
        <p style="color: var(--fg-muted);">no stuck WIs — pipeline is clean</p>
      <% else %>
        <table class="leaderboard">
          <thead>
            <tr>
              <th>Repo</th>
              <th>Work item</th>
              <th>Node</th>
              <th style="text-align: right;">Stalled (s)</th>
              <th style="text-align: right;">Alerts (1h)</th>
            </tr>
          </thead>
          <tbody>
            <%= for w <- @stuck_wis do %>
              <tr>
                <td>{w.repo_id}</td>
                <td><code>{w.work_item_id}</code></td>
                <td>{w.current_node_id}</td>
                <td style="text-align: right;">{w.stalled_secs}</td>
                <td style="text-align: right;">{w.recent_alerts}</td>
              </tr>
            <% end %>
          </tbody>
        </table>
      <% end %>
    </.card>

    <.card title="Stuck WIs awaiting human triage">
      <p class="lede">
        Issues whose escalation ladder is exhausted (latest version
        hit <code>terminal_reached: human_required</code>) and that
        haven't been acknowledged. One row per GitHub issue; cost
        sums every version of the lineage.
      </p>
      <%= if @stuck_human_required == [] do %>
        <p style="color: var(--fg-muted);">no stuck human_required WIs ✓</p>
      <% else %>
        <table class="leaderboard">
          <thead>
            <tr>
              <th>Repo</th>
              <th>Issue</th>
              <th>Latest WI</th>
              <th style="text-align: right;">Total $</th>
              <th style="text-align: right;">Age</th>
            </tr>
          </thead>
          <tbody>
            <%= for w <- @stuck_human_required do %>
              <tr>
                <td>{w.repo_id}</td>
                <td>
                  <%= if w.github_url do %>
                    <a href={w.github_url} target="_blank">#{w.github_issue}</a>
                  <% else %>
                    #{w.github_issue}
                  <% end %>
                </td>
                <td><code>{w.latest_work_item_id}</code></td>
                <td style="text-align: right;">
                  ${:erlang.float_to_binary(w.total_cost_usd, decimals: 2)}
                </td>
                <td style="text-align: right;">{format_age_secs(w.age_secs)}</td>
              </tr>
            <% end %>
          </tbody>
        </table>
      <% end %>
    </.card>

    <.card title="Routing validity (last 5 min)">
      <p class="lede">
        Each <code>node_entered: implementing</code> in the window. (Blackbox
        can't classify against the pipeline YAML — size/concern are shown as-is
        from the event payload.)
      </p>
      <%= if @routing_validity == [] do %>
        <p style="color: var(--fg-muted);">no new implementing entries</p>
      <% else %>
        <div class="metric-grid" style="margin-bottom: 12px;">
          <.metric
            label="Entries"
            value={Integer.to_string(length(@routing_validity))}
            tone={:muted}
          />
          <.metric
            label="Flagged"
            value={Integer.to_string(routing_flagged_count(@routing_validity))}
            tone={routing_flagged_tone(@routing_validity)}
          />
        </div>
        <table class="leaderboard">
          <thead>
            <tr>
              <th>Repo</th>
              <th>Work item</th>
              <th>Size</th>
              <th>Arm</th>
              <th>Model / effort</th>
              <th>Concern</th>
            </tr>
          </thead>
          <tbody>
            <%= for r <- @routing_validity do %>
              <tr>
                <td>{r.repo_id}</td>
                <td><code>{r.work_item_id}</code></td>
                <td>{format_size(r.size)}</td>
                <td>{r.ab_arm || "—"}</td>
                <td>{r.model || "?"} / {r.effort || "?"}</td>
                <td>
                  <%= if r.concern do %>
                    <.pill tone={:fail}>{r.concern}</.pill>
                  <% else %>
                    <.pill tone={:ok}>ok</.pill>
                  <% end %>
                </td>
              </tr>
            <% end %>
          </tbody>
        </table>
      <% end %>
    </.card>

    <.card title="Stage distribution">
      <p class="lede">
        Current node per WI (most recent <code>node_entered</code>), grouped.
      </p>
      <%= if @stage_distribution == [] do %>
        <p style="color: var(--fg-muted);">no stages observed</p>
      <% else %>
        <table class="shift">
          <thead>
            <tr>
              <th>Node</th>
              <th style="text-align: right;">Count</th>
            </tr>
          </thead>
          <tbody>
            <%= for s <- @stage_distribution do %>
              <tr>
                <td><strong>{s.node_id}</strong></td>
                <td style="text-align: right;">{s.count}</td>
              </tr>
            <% end %>
          </tbody>
        </table>
      <% end %>
    </.card>

    <.card title="Behavioral signals (per 1K tool calls)">
      <p class="lede">
        Thresholds from
        <a
          href="https://github.com/anthropics/claude-code/issues/42796"
          style="color: var(--fg-muted);"
        >
          anthropics/claude-code#42796
        </a>
        — rising values mean shallower thinking.
      </p>
      <div class="metric-grid">
        <.metric
          label="Reasoning loops/1K"
          value={format_float(@summary.avg_reasoning_loops_per_1k)}
          tone={reasoning_1k_tone(@summary.avg_reasoning_loops_per_1k)}
        />
        <.metric
          label="Avoidance/1K"
          value={format_float(@summary.avg_simplest_per_1k)}
          tone={simplest_1k_tone(@summary.avg_simplest_per_1k)}
        />
        <.metric
          label="Self-admitted/1K"
          value={format_float(@summary.avg_self_admitted_per_1k)}
          tone={self_admitted_1k_tone(@summary.avg_self_admitted_per_1k)}
        />
        <.metric
          label="Edits w/o read %"
          value={format_pct_raw(@summary.avg_edits_without_read_pct)}
          tone={ewpr_pct_tone(@summary.avg_edits_without_read_pct)}
        />
        <.metric
          label="Executions observed"
          value={Integer.to_string(@summary.total_executions)}
          tone={:muted}
        />
      </div>
    </.card>

    <.card title="Research quality">
      <p class="lede">
        Read:Edit ≥6.6 research-first. Research:Mutation ≥8.7 healthy. Write% ≤5% surgical.
        Edits w/o read &lt;6% disciplined.
      </p>
      <div class="metric-grid">
        <.metric
          label="Avg Read:Edit"
          value={format_float(@summary.avg_read_edit)}
          tone={read_edit_tone(@summary.avg_read_edit)}
        />
        <.metric
          label="Avg Research:Mutation"
          value={format_float(@summary.avg_research_mutation)}
          tone={research_tone(@summary.avg_research_mutation)}
        />
        <.metric
          label="Avg Write% of mutations"
          value={format_pct_raw(@summary.avg_write_pct_mutation)}
          tone={write_pct_tone(@summary.avg_write_pct_mutation)}
        />
      </div>
    </.card>

    <.card title="Thinking depth">
      <p class="lede">
        Median ≥2,000 chars healthy. &lt;1,000 degraded. &lt;600 critical (#42796 signature correlation r=0.971).
      </p>
      <div class="metric-grid">
        <.metric
          label="Median thinking depth"
          value={format_count(@summary.avg_median_thinking_depth)}
          tone={thinking_tone(@summary.avg_median_thinking_depth)}
        />
        <.metric
          label="Thinking turn ratio"
          value={format_pct_val(@summary.avg_thinking_turn_ratio)}
          tone={thinking_ratio_tone(@summary.avg_thinking_turn_ratio)}
        />
      </div>
    </.card>

    <.card title="Context efficiency">
      <div class="metric-grid">
        <.metric
          label="Avg context tokens"
          value={format_count(@summary.avg_context_tokens)}
          tone={:muted}
        />
        <.metric
          label="Max context tokens"
          value={format_count(@summary.max_context_tokens)}
          tone={:muted}
        />
        <.metric
          label="Avg cache hit ratio"
          value={format_pct_val(@summary.avg_cache_hit_ratio)}
          tone={cache_hit_tone(@summary.avg_cache_hit_ratio)}
        />
      </div>
    </.card>

    <.card title="User sentiment">
      <p class="lede">
        Positive:negative ≥4.4:1 healthy. &lt;3.5 alert. &lt;3.0 degraded (#42796).
        Pipeline-only runs show 0:0 (no human interaction).
      </p>
      <div class="metric-grid">
        <.metric
          label="Sentiment ratio"
          value={format_float(@summary.avg_sentiment_ratio)}
          tone={sentiment_tone(@summary.avg_sentiment_ratio)}
        />
      </div>
    </.card>

    <.card title="GitHub API rate limit">
      <div :if={is_nil(@rate_limit)} class="empty-state">
        No sample — rate-limit tracking lives in the crew BEAM (not in the events.db).
      </div>

      <div :if={not is_nil(@rate_limit)} class="metric-grid">
        <.metric
          label="Remaining"
          value={Integer.to_string(@rate_limit.remaining)}
          tone={rate_limit_tone(@rate_limit.remaining)}
        />
        <.metric
          label="Limit"
          value={Integer.to_string(@rate_limit.limit)}
          tone={:muted}
        />
        <.metric
          label="Resets in"
          value={format_resets_in(@rate_limit.resets_at)}
          tone={:muted}
        />
      </div>
    </.card>

    <.card title="Exit statuses">
      <div :if={@summary.exit_statuses == %{}} class="empty-state">
        No completed executions yet.
      </div>
      <ul :if={@summary.exit_statuses != %{}} class="nav-list">
        <li :for={{status, count} <- Enum.sort(@summary.exit_statuses)}>
          <.pill tone={status_tone(status)}>{status}</.pill>
          · {count}
        </li>
      </ul>
    </.card>

    <.card title="Watch alerts">
      <:actions>
        <.pill tone={watch_tone(@commander)}>
          {@commander.total_alerts} active · {@commander.total_repos} repos
        </.pill>
      </:actions>

      <div :if={@commander.total_alerts == 0} class="empty-state">
        Live watch alerts live in the crew BEAM — not surfaced by the recorder.
      </div>

      <div :if={@commander.total_alerts > 0}>
        <div class="metric-grid">
          <.metric
            :for={{severity, count} <- @commander.by_severity}
            label={"Severity: #{severity}"}
            value={Integer.to_string(count)}
            tone={severity_tone(severity)}
          />
        </div>

        <table class="shift" style="margin-top: 16px;">
          <thead>
            <tr>
              <th>Repo</th>
              <th>Stalls</th>
              <th>Zombies</th>
              <th>Last swept</th>
            </tr>
          </thead>
          <tbody>
            <tr :for={{repo_id, sweep} <- @commander.repos}>
              <td><strong>{repo_id}</strong></td>
              <td>{sweep.stalls}</td>
              <td>{sweep.zombies}</td>
              <td>{sweep.swept_at}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </.card>

    <.card title="Per-node failure rate">
      <div :if={@summary.failure_rates == []} class="empty-state">
        No executions observed yet.
      </div>
      <table :if={@summary.failure_rates != []} class="shift">
        <thead>
          <tr>
            <th>Node</th>
            <th>Failure rate</th>
          </tr>
        </thead>
        <tbody>
          <tr :for={row <- @summary.failure_rates}>
            <td><strong>{row.node_id}</strong></td>
            <td>
              <.pill tone={fail_tone(row.fail_pct)}>{format_pct(row.fail_pct)}</.pill>
            </td>
          </tr>
        </tbody>
      </table>
    </.card>

    <.card title="PR Guardian">
      <div class="metric-grid">
        <.metric label="CI Fixes Dispatched" value={@pr_guardian.dispatched} />
        <.metric
          label="Fixed"
          value={@pr_guardian.fixed}
          tone={guardian_tone(@pr_guardian.success_rate)}
        />
        <.metric
          label="Exhausted"
          value={@pr_guardian.exhausted}
          tone={if @pr_guardian.exhausted > 0, do: :warn, else: :ok}
        />
        <.metric
          label="Success Rate"
          value={"#{@pr_guardian.success_rate}%"}
          tone={guardian_tone(@pr_guardian.success_rate)}
        />
      </div>
    </.card>

    <.card title="Decomposition">
      <div class="metric-grid">
        <.metric label="Issues Decomposed" value={@decomposition.issues_decomposed} />
        <.metric label="Sub-issues Spawned" value={@decomposition.sub_issues_spawned} />
        <.metric label="Avg Sub-issues" value={@decomposition.avg_sub_issues} />
      </div>
    </.card>

    <.card title="Event Store">
      <div class="metric-grid">
        <.metric
          label="DB Size"
          value={@event_store.db_size_human}
          tone={db_size_tone(@event_store.db_size_bytes)}
        />
      </div>
    </.card>
    """
  end

  defp guardian_tone(rate) when is_number(rate) and rate >= 80, do: :ok
  defp guardian_tone(rate) when is_number(rate) and rate >= 50, do: :warn
  defp guardian_tone(_), do: :muted

  defp db_size_tone(bytes) when is_integer(bytes) and bytes < 100_000_000, do: :ok
  defp db_size_tone(bytes) when is_integer(bytes) and bytes < 500_000_000, do: :warn
  defp db_size_tone(_), do: :fail

  defp format_float(n) when is_number(n), do: :erlang.float_to_binary(n * 1.0, decimals: 2)
  defp format_float(_), do: "—"

  defp format_pct(n) when is_number(n),
    do: :erlang.float_to_binary(n * 100.0, decimals: 1) <> "%"

  defp format_pct(_), do: "—"

  defp reasoning_1k_tone(n) when is_number(n) and n < 8.2, do: :ok
  defp reasoning_1k_tone(n) when is_number(n) and n < 20.0, do: :warn
  defp reasoning_1k_tone(_), do: :fail

  defp simplest_1k_tone(n) when is_number(n) and n < 2.7, do: :ok
  defp simplest_1k_tone(n) when is_number(n) and n < 6.0, do: :warn
  defp simplest_1k_tone(_), do: :fail

  defp self_admitted_1k_tone(n) when is_number(n) and n < 0.1, do: :ok
  defp self_admitted_1k_tone(n) when is_number(n) and n < 0.5, do: :warn
  defp self_admitted_1k_tone(_), do: :fail

  defp ewpr_pct_tone(n) when is_number(n) and n < 6.0, do: :ok
  defp ewpr_pct_tone(n) when is_number(n) and n < 25.0, do: :warn
  defp ewpr_pct_tone(_), do: :fail

  defp status_tone("pass"), do: :ok
  defp status_tone("hold"), do: :warn
  defp status_tone("force_approved"), do: :warn
  defp status_tone("escalated"), do: :fail
  defp status_tone(_), do: :muted

  defp fail_tone(n) when is_number(n) and n < 0.1, do: :ok
  defp fail_tone(n) when is_number(n) and n < 0.3, do: :warn
  defp fail_tone(_), do: :fail

  defp routing_flagged_count(rows), do: Enum.count(rows, &(&1.concern != nil))

  defp routing_flagged_tone(rows) do
    case routing_flagged_count(rows) do
      0 -> :ok
      _ -> :fail
    end
  end

  defp format_size(nil), do: "UNSIZED"
  defp format_size(size) when is_atom(size), do: Atom.to_string(size)
  defp format_size(other), do: to_string(other)

  defp watch_tone(%{total_alerts: 0}), do: :ok

  defp watch_tone(%{by_severity: severities}) do
    cond do
      Map.get(severities, :critical, 0) > 0 -> :fail
      Map.get(severities, :warn, 0) > 0 -> :warn
      true -> :info
    end
  end

  defp watch_tone(_), do: :muted

  defp severity_tone(:critical), do: :fail
  defp severity_tone(:warn), do: :warn
  defp severity_tone(:info), do: :info
  defp severity_tone(_), do: :muted

  defp read_edit_tone(n) when is_number(n) and n >= 6.6, do: :ok
  defp read_edit_tone(n) when is_number(n) and n >= 3.0, do: :warn
  defp read_edit_tone(_), do: :fail

  defp research_tone(n) when is_number(n) and n >= 8.7, do: :ok
  defp research_tone(n) when is_number(n) and n >= 3.0, do: :warn
  defp research_tone(_), do: :fail

  defp write_pct_tone(n) when is_number(n) and n <= 5.0, do: :ok
  defp write_pct_tone(n) when is_number(n) and n <= 8.0, do: :warn
  defp write_pct_tone(_), do: :fail

  defp cache_hit_tone(n) when is_number(n) and n >= 0.7, do: :ok
  defp cache_hit_tone(n) when is_number(n) and n >= 0.3, do: :warn
  defp cache_hit_tone(_), do: :fail

  defp thinking_tone(n) when is_number(n) and n >= 2000, do: :ok
  defp thinking_tone(n) when is_number(n) and n >= 1000, do: :warn
  defp thinking_tone(_), do: :fail

  defp thinking_ratio_tone(n) when is_number(n) and n >= 0.8, do: :ok
  defp thinking_ratio_tone(n) when is_number(n) and n >= 0.5, do: :warn
  defp thinking_ratio_tone(_), do: :fail

  defp sentiment_tone(+0.0), do: :muted
  defp sentiment_tone(n) when is_number(n) and n >= 4.4, do: :ok
  defp sentiment_tone(n) when is_number(n) and n >= 3.0, do: :warn
  defp sentiment_tone(_), do: :fail

  defp format_pct_raw(n) when is_number(n),
    do: :erlang.float_to_binary(n * 1.0, decimals: 1) <> "%"

  defp format_pct_raw(_), do: "—"

  defp format_pct_val(n) when is_number(n),
    do: :erlang.float_to_binary(n * 100.0, decimals: 1) <> "%"

  defp format_pct_val(_), do: "—"

  defp format_count(n) when is_integer(n) and n >= 1_000_000,
    do: Float.round(n / 1_000_000, 1) |> to_string() |> Kernel.<>("M")

  defp format_count(n) when is_integer(n) and n >= 1_000,
    do: Float.round(n / 1_000, 1) |> to_string() |> Kernel.<>("k")

  defp format_count(n) when is_integer(n), do: Integer.to_string(n)
  defp format_count(_), do: "—"

  defp rate_limit_tone(n) when is_integer(n) and n > 1000, do: :ok
  defp rate_limit_tone(n) when is_integer(n) and n > 250, do: :warn
  defp rate_limit_tone(n) when is_integer(n), do: :fail
  defp rate_limit_tone(_), do: :muted

  defp format_resets_in(resets_at) when is_integer(resets_at) do
    diff = resets_at - System.system_time(:second)

    cond do
      diff <= 0 -> "now"
      diff < 60 -> "#{diff}s"
      diff < 3600 -> "#{div(diff, 60)}m"
      true -> "#{div(diff, 3600)}h #{div(rem(diff, 3600), 60)}m"
    end
  end

  defp format_resets_in(_), do: "—"
end
