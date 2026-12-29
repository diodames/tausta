#!/usr/bin/env bash
# Install the launchd job:
# - 2:00 AM Mon–Fri if the Mac is awake
# - otherwise the next time the Mac is awake that weekday, at most once per day

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.tausta.nightly-batch"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"

chmod +x "$ROOT/scripts/nightly-batch.sh" "$ROOT/scripts/install-nightly-batch.sh"

mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/data"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${ROOT}/scripts/nightly-batch.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${ROOT}</string>
  <key>StartCalendarInterval</key>
  <array>
    <dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>2</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Weekday</key><integer>2</integer><key>Hour</key><integer>2</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Weekday</key><integer>3</integer><key>Hour</key><integer>2</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Weekday</key><integer>4</integer><key>Hour</key><integer>2</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Weekday</key><integer>5</integer><key>Hour</key><integer>2</integer><key>Minute</key><integer>0</integer></dict>
  </array>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>TAUSTA_BATCH_SCHEDULED</key>
    <string>1</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${ROOT}/data/nightly-batch.log</string>
  <key>StandardErrorPath</key>
  <string>${ROOT}/data/nightly-batch.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST"
launchctl enable "gui/${UID_NUM}/${LABEL}"

if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -q "scripts/nightly-batch.sh"; then
    echo "Old cron entry is still installed. Remove it with: crontab -l | grep -v scripts/nightly-batch.sh | crontab -"
  fi
fi

echo "Installed ${LABEL}"
echo "Plist: ${PLIST}"
launchctl print "gui/${UID_NUM}/${LABEL}" | sed -n '1,30p'
