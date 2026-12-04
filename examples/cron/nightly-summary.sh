#!/usr/bin/env bash
# Every night: post yesterday's error log to the group for summarizing, wait for an accepted
# summary, and print it. cron mails a job's output to MAILTO, so the summary arrives by email.
#
#   BITBREAK_DATA_DIR  the local daemon's data dir (default /var/lib/bitbreak)
#   LOG_CMD            the command that prints the log (default: yesterday's journal errors)
#   WAIT_SECONDS       how long to wait for the summary (default 3600)
set -euo pipefail
export BITBREAK_DATA_DIR="${BITBREAK_DATA_DIR:-/var/lib/bitbreak}"
LOG_CMD="${LOG_CMD:-journalctl --since yesterday --until today --priority err --no-pager}"
WAIT_SECONDS="${WAIT_SECONDS:-3600}"
id="logsum-$(date +%F)"

# Post the task once per day. A rerun on the same day waits for the task already posted.
# The JSON is built with node, which is already installed, because bitbreak runs on it.
bitbreak status "$id" > /dev/null 2>&1 || $LOG_CMD | node -e '
  let log = "";
  process.stdin.on("data", (d) => (log += d));
  process.stdin.on("end", () =>
    process.stdout.write(JSON.stringify({
      task_id: process.argv[1],
      worker_type: "summarize",
      instructions: "Summarize these error log lines by cause, most frequent first. Reply in Markdown.",
      payload: { log },
    })),
  );' "$id" | bitbreak post - > /dev/null

# Exit codes: 0 accepted, 2 not done in time, 3 rejected or out of attempts.
if bitbreak wait "$id" --timeout "$WAIT_SECONDS" > /dev/null; then
  bitbreak results "$id"
else
  code=$?
  echo "no summary for $id: bitbreak wait exited with $code" >&2
  exit "$code"
fi
