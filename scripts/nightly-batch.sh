#!/usr/bin/env bash
# S&P 500 batch: analyze, export JSON, commit, push.
# launchd starts this at 2:00 AM Mon–Fri, and periodically while the Mac is awake.
# A scheduled start runs at most once per weekday. Manual run: npm run batch:nightly

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$ROOT/data/nightly-batch.log"
LOCKDIR="$ROOT/data/nightly-batch.lock"
STAMP="$ROOT/data/nightly-batch.last-success"
MAX_LOG_BYTES=$((5 * 1024 * 1024))
LOCK_STALE_SECS=$((3 * 60 * 60))

export HOME="${HOME:-/Users/diodames}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export NVM_DIR="$HOME/.nvm"
# shellcheck source=/dev/null
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

mkdir -p "$ROOT/data"

today="$(date '+%Y-%m-%d')"
weekday="$(date '+%u')" # 1=Mon … 7=Sun

# Scheduled polls should be cheap: skip before caffeinate/log rotation when possible.
if [ "${TAUSTA_BATCH_SCHEDULED:-}" = "1" ]; then
  if [ "$weekday" -gt 5 ]; then
    exit 0
  fi
  if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$today" ]; then
    exit 0
  fi
fi

# Keep the Mac awake for the ~40 min run.
if [ -z "${TAUSTA_CAFFEINATED:-}" ] && [ -x /usr/bin/caffeinate ]; then
  export TAUSTA_CAFFEINATED=1
  exec /usr/bin/caffeinate -i "$0" "$@"
fi

if [ -f "$LOG" ]; then
  log_bytes="$(stat -f%z "$LOG" 2>/dev/null || echo 0)"
  if [ "$log_bytes" -gt "$MAX_LOG_BYTES" ]; then
    mv "$LOG" "$LOG.1"
  fi
fi

exec >> "$LOG" 2>&1
echo "=== $(date '+%Y-%m-%d %H:%M:%S %Z') nightly batch start ==="

if [ -d "$LOCKDIR" ]; then
  lock_age=$(( $(date +%s) - $(stat -f%m "$LOCKDIR") ))
  if [ "$lock_age" -gt "$LOCK_STALE_SECS" ]; then
    echo "Removing stale lock (${lock_age}s old)"
    rmdir "$LOCKDIR" 2>/dev/null || true
  fi
fi

if ! mkdir "$LOCKDIR" 2>/dev/null; then
  echo "Another nightly batch is already running — skip"
  exit 0
fi
trap 'rmdir "$LOCKDIR" 2>/dev/null || true' EXIT

cd "$ROOT"

branch="$(git rev-parse --abbrev-ref HEAD)"
if [ "$branch" != "main" ]; then
  echo "Refusing to run: expected branch main, found $branch"
  exit 1
fi

npm run batch

git add data/latest-run.json data/previous-run.json
if git diff --cached --quiet; then
  echo "No changes to screener JSON — skip commit"
else
  git commit -m "Nightly screener batch ($(date '+%Y-%m-%d'))"
fi

# Cron/launchd cannot prompt for GitHub credentials. Use the logged-in gh helper
# for this process only; do not write git config.
GH_BIN="$(command -v gh || true)"
if [ -z "$GH_BIN" ]; then
  echo "gh is not installed — cannot push screener batch"
  exit 1
fi

export GIT_TERMINAL_PROMPT=0
git_auth=(git -c credential.helper= -c "credential.helper=!${GH_BIN} auth git-credential")
"${git_auth[@]}" fetch origin main
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Working tree is dirty after the batch commit — refusing to rebase/push"
  exit 1
fi
"${git_auth[@]}" pull --rebase origin main
"${git_auth[@]}" push origin HEAD:main
echo "Pushed screener batch to origin/main"

echo "$today" > "$STAMP"
echo "=== $(date '+%Y-%m-%d %H:%M:%S %Z') nightly batch done ==="
