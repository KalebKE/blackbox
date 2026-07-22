import Config

# We don't run a server during test. If one is required,
# you can enable the server option below.
config :blackbox, BlackboxWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: 4002],
  secret_key_base: "BMWbSYpEnTRA1w81TKbU3Y2kNHprnxCJMrSgoMN3xodhwqiUkdJATjDARVpuSirr",
  server: false

# Tests NEVER touch the real events.db. Default to a throwaway tmp path; each
# test overrides `:events_db_path` per-test to its own fixture DB.
config :blackbox, :events_db_path, Path.join(System.tmp_dir!(), "blackbox_test_default.db")

# Tests NEVER write ~/.blackbox. Default the canonical store to a throwaway tmp
# path; each test overrides `:store_db_path` per-test to its own fixture DB.
config :blackbox, :store_db_path, Path.join(System.tmp_dir!(), "blackbox_store_test_default.db")

# No ingest scan loop and no pricing seeding during tests — adapters/metrics are
# exercised directly with fixture data and per-test store paths.
config :blackbox, ingest_enabled: false
config :blackbox, start_rates: false

# Tag vocabulary paths point at throwaway tmp locations so tests never read the
# real ~/.blackbox rules/session-tags files; tag tests inject their own.
config :blackbox, :rules_path, Path.join(System.tmp_dir!(), "blackbox_test_rules_absent.yaml")

config :blackbox,
       :session_tags_path,
       Path.join(System.tmp_dir!(), "blackbox_test_session_tags_absent.jsonl")

# Never shell out to `rtk` during tests — Blackbox.RTK degrades to a typed
# empty result (fast, deterministic, no ~/.claude crawl).
config :blackbox, :skip_cost_sync, true

# Print only warnings and errors during test
config :logger, level: :warning

# Initialize plugs at runtime for faster test compilation
config :phoenix, :plug_init_mode, :runtime

# Enable helpful, but potentially expensive runtime checks
config :phoenix_live_view,
  enable_expensive_runtime_checks: true

# Sort query params output of verified routes for robust url comparisons
config :phoenix,
  sort_verified_routes_query_params: true
