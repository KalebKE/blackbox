defmodule Blackbox.Application do
  # See https://hexdocs.pm/elixir/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    children = [
      BlackboxWeb.Telemetry,
      {DNSCluster, query: Application.get_env(:blackbox, :dns_cluster_query) || :ignore},
      {Phoenix.PubSub, name: Blackbox.PubSub},
      # Optional single-flight gate for the rtk cost/savings shell-out. Callers
      # (Blackbox.Queries.build_ledger_summary) fall back to a direct cached
      # fetch when this isn't running, so its absence never breaks reads/tests.
      Blackbox.RTK,
      # Start to serve requests, typically the last entry
      BlackboxWeb.Endpoint
    ]

    # See https://hexdocs.pm/elixir/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: Blackbox.Supervisor]
    Supervisor.start_link(children, opts)
  end

  # Tell Phoenix to update the endpoint configuration
  # whenever the application is updated.
  @impl true
  def config_change(changed, _new, removed) do
    BlackboxWeb.Endpoint.config_change(changed, removed)
    :ok
  end
end
