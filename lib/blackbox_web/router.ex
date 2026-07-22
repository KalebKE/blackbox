defmodule BlackboxWeb.Router do
  use BlackboxWeb, :router

  pipeline :browser do
    plug :accepts, ["html"]
    plug :fetch_session
    plug :fetch_live_flash
    plug :put_root_layout, html: {BlackboxWeb.Layouts, :root}
    plug :protect_from_forgery
    plug :put_secure_browser_headers
  end

  scope "/", BlackboxWeb do
    pipe_through :browser

    # `/` is the efficiency dashboard — blackbox's headline product. Ledger and
    # Vitals remain as the skeleton-crew deep-dive pages.
    live "/", EfficiencyLive, :index
    live "/ledger", LedgerLive, :index
    live "/vitals", VitalsLive, :index
  end
end
