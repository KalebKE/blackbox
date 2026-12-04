#!/usr/bin/env bash
#
# Install the daily blackbox pricing check as a macOS LaunchAgent.
#
# Model pricing drifts and new models appear constantly; a stale rate table
# does not fail loudly, it just reports plausible wrong dollars. This runs
# `blackbox rates --check --json` once a day and leaves the result in a log.
#
#   ./scripts/install-rates-agent.sh            # write the plist, print next steps
#   ./scripts/install-rates-agent.sh --load     # write it AND load it now
#   ./scripts/install-rates-agent.sh --apply    # check AND write first rates for new models
#   ./scripts/install-rates-agent.sh --uninstall
#
# --check only reports (exit 1 on findings). --apply also writes a first rate
# for each model that has none, effective from its first use; changes to
# models already priced stay in the report for a human to apply.
set -euo pipefail

LABEL="com.tracqi.blackbox.rates"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/.blackbox/logs"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Deliberately off the :00 mark — every cron on the planet fires at 09:00.
HOUR=9
MINUTE=17

MODE="--check"
LOAD=0
for arg in "$@"; do
  case "$arg" in
    --apply) MODE="--check --apply-new" ;;
    --load) LOAD=1 ;;
    --uninstall)
      launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
      rm -f "$PLIST"
      echo "uninstalled $LABEL"
      exit 0
      ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

command -v npx >/dev/null || { echo "npx not found in PATH" >&2; exit 1; }
NODE_BIN="$(dirname "$(command -v node)")"

mkdir -p "$LOG_DIR" "$(dirname "$PLIST")"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>cd $REPO &amp;&amp; npx tsx src/cli/index.ts rates $MODE --json</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$NODE_BIN:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>$HOUR</integer>
    <key>Minute</key><integer>$MINUTE</integer>
  </dict>
  <!-- Catch up if the Mac was asleep at the scheduled time. -->
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>$LOG_DIR/rates.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/rates.err.log</string>
</dict>
</plist>
PLIST_EOF

echo "wrote $PLIST"
echo "  mode:     blackbox rates $MODE --json"
echo "  schedule: daily at $(printf '%02d:%02d' "$HOUR" "$MINUTE")"
echo "  logs:     $LOG_DIR/rates.log"

if [ "$LOAD" -eq 1 ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "loaded. run now with: launchctl kickstart -k gui/$(id -u)/$LABEL"
else
  echo
  echo "not loaded. to enable:"
  echo "  launchctl bootstrap gui/$(id -u) $PLIST"
  echo "to run once immediately:"
  echo "  launchctl kickstart -k gui/$(id -u)/$LABEL"
fi
