// Tests must NEVER touch the developer's real environment: pin every
// user-machine config surface at a nonexistent path. Tests that need one
// point the env var at a fixture (per-test env always overrides these).
process.env.BLACKBOX_EVENTS_DB = "/nonexistent/blackbox-test/events.db";
process.env.BLACKBOX_LEGACY_EVENTS_DB = "/nonexistent/blackbox-test/legacy-events.db";
process.env.BLACKBOX_CONFIG = "/nonexistent/blackbox-test/config.yaml";
process.env.BLACKBOX_REPOS = "/nonexistent/blackbox-test/repos.yaml";
process.env.BLACKBOX_RULES = "/nonexistent/blackbox-test/rules.yaml";
process.env.BLACKBOX_POINTS = "/nonexistent/blackbox-test/points.yaml";
process.env.BLACKBOX_SESSION_TAGS = "/nonexistent/blackbox-test/session-tags.jsonl";
process.env.BLACKBOX_ANTIGRAVITY_ROOT = "/nonexistent/blackbox-test/antigravity-cli";
