#!/usr/bin/env bash
# Every morning: post yesterday's Jellyfin errors to the colony for summarizing, wait for an
# accepted summary, and send it to your phone with ntfy. Runs from cron as the bitbreak user.
#
#   NTFY_URL           where to send the summary, e.g. https://ntfy.sh/<your-topic>.
#                      Unset: print the summary instead.
#   JELLYFIN_LOG_DIR   Jellyfin's log dir (default /var/log/jellyfin, as the Debian package sets it)
#   LOG_FILES          the log files to read (default: yesterday's, log_YYYYMMDD*.log)
#   WAIT_SECONDS       how long to wait for the summary (default 3600)
#   TASK_LABEL         the task's label, unique among this member's tasks
#                      (default jellyfin-errors-<yesterday's date>)
set -euo pipefail
export BITBREAK_DATA_DIR="${BITBREAK_DATA_DIR:-/var/lib/bitbreak}"
JELLYFIN_LOG_DIR="${JELLYFIN_LOG_DIR:-/var/log/jellyfin}"
day="$(date -d yesterday +%F)"
LOG_FILES="${LOG_FILES:-$JELLYFIN_LOG_DIR/log_$(date -d yesterday +%Y%m%d)*.log}"
WAIT_SECONDS="${WAIT_SECONDS:-3600}"
label="${TASK_LABEL:-jellyfin-errors-$day}"

notify() { # notify <title> <priority>, message on stdin
  if [ -n "${NTFY_URL:-}" ]; then
    curl -fsS -H "Title: $1" -H "Priority: $2" -H "Markdown: yes" --data-binary @- "$NTFY_URL" > /dev/null
  else
    cat
  fi
}

shopt -s nullglob
# shellcheck disable=SC2206 # LOG_FILES is a glob
files=($LOG_FILES)
if [ ${#files[@]} -eq 0 ]; then
  echo "No Jellyfin log files match $LOG_FILES." | notify "Jellyfin summary failed" high
  exit 1
fi
# Error and fatal lines only. The last 500 keep the prompt a manageable size.
errors="$(cat "${files[@]}" | { grep -E '^\[[^]]+\] \[(ERR|FTL)\]' || true; } | tail -n 500)"
if [ -z "$errors" ]; then
  echo "no Jellyfin errors on $day"
  exit 0
fi

# Commands name the task by this member's key and the task's label.
task="$(bitbreak key)/$label"

# Post the task once per day. A rerun on the same day waits for the task already posted.
# The JSON is built with node, which is already installed, because bitbreak runs on it. The check
# keeps the summary short enough for one ntfy message: the media server's daemon sends a longer one
# back, and the model machine tries again.
if ! bitbreak task "$task" > /dev/null 2>&1; then
  printf '%s' "$errors" | node -e '
    let log = "";
    process.stdin.on("data", (d) => (log += d));
    process.stdin.on("end", () =>
      process.stdout.write(JSON.stringify({
        label: process.argv[1],
        worker_type: "summarization",
        instructions: "These are error lines from a Jellyfin media server log. Group them by cause, most frequent first. For each cause, give a likely fix in one sentence. Reply in Markdown, under 200 words.",
        data: { log },
        checks: { max_chars: 3000 },
      })),
    );' "$label" | bitbreak post - > /dev/null
fi

# Exit codes: 0 accepted, 2 not done in time, 3 rejected, withdrawn or out of attempts.
if bitbreak wait "$task" --timeout "$WAIT_SECONDS" > /dev/null; then
  bitbreak results "$task" | notify "Jellyfin errors on $day" default
else
  code=$?
  echo "No summary for $label: bitbreak wait exited with $code." | notify "Jellyfin summary failed" high
  exit "$code"
fi
