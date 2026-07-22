# This file is responsible for configuring your application
# and its dependencies with the aid of the Config module.
#
# This configuration file is loaded before any dependency and
# is restricted to this project.

# General application configuration
import Config

config :blackbox,
  generators: [timestamp_type: :utc_datetime]

# Path to skeleton-crew's event store. Blackbox is a PURE READER of this
# SQLite (WAL mode, safe for cross-process reads) and NEVER writes it.
# Overridden per-test to point at a tmp fixture DB.
config :blackbox, :events_db_path, Path.expand("~/.skeleton-crew/events.db")

# Blackbox's OWN canonical database (WAL). This is the ONLY db blackbox writes.
# Overridden per-test to a tmp path.
config :blackbox, :store_db_path, Path.expand("~/.blackbox/blackbox.db")

# User-controlled tag vocabulary. `rules_path` is an ordered YAML rule list
# (missing = shipped defaults only). `session_tags_path` is the JSONL file drop
# the `blackbox-tag` hook appends to. Both default under ~/.blackbox; tests
# inject tmp paths.
config :blackbox, :rules_path, Path.expand("~/.blackbox/rules.yaml")
config :blackbox, :session_tags_path, Path.expand("~/.blackbox/session-tags.jsonl")

# The ingest scan loop (claude/codex/skeleton-crew adapters) + pricing seeding
# run in dev/prod. Both are disabled in test (see config/test.exs).
config :blackbox, ingest_enabled: true
config :blackbox, start_rates: true

# Configure the endpoint
config :blackbox, BlackboxWeb.Endpoint,
  url: [host: "localhost"],
  adapter: Bandit.PhoenixAdapter,
  render_errors: [
    formats: [html: BlackboxWeb.ErrorHTML, json: BlackboxWeb.ErrorJSON],
    layout: false
  ],
  pubsub_server: Blackbox.PubSub,
  live_view: [signing_salt: "38Lcu4jm"]

# Configure Elixir's Logger
config :logger, :default_formatter,
  format: "$time $metadata[$level] $message\n",
  metadata: [:request_id]

# Use Jason for JSON parsing in Phoenix
config :phoenix, :json_library, Jason

# Import environment specific config. This must remain at the bottom
# of this file so it overrides the configuration defined above.
import_config "#{config_env()}.exs"
