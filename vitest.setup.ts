// Tests must NEVER touch real databases: point the crew events.db default at
// a nonexistent path. Tests that need one pass an explicit fixture path
// (which always overrides this env default).
process.env.BLACKBOX_EVENTS_DB = "/nonexistent/blackbox-test/events.db";
