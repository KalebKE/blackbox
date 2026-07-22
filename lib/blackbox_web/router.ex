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

  pipeline :api do
    plug :accepts, ["json"]
  end

  scope "/", BlackboxWeb do
    pipe_through :browser

    # `/` is the efficiency dashboard — blackbox's headline product. Ledger and
    # Vitals remain as the skeleton-crew deep-dive pages.
    live "/", EfficiencyLive, :index
    live "/ledger", LedgerLive, :index
    live "/vitals", VitalsLive, :index
  end

  # Localhost push API — the universal integration path (lmstudio/gastown/etc).
  # The endpoint binds localhost by default; no additional auth in this round.
  scope "/api/v1", BlackboxWeb do
    pipe_through :api

    post "/usage", PushController, :usage
    post "/work", PushController, :work
    post "/tags", PushController, :tags
  end
end
