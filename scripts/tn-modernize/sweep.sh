#!/usr/bin/env bash
# sweep.sh: after run-all.sh workers finish, record any rows a stopped batch
# left for a rerun, then add them to each book's existing tn-modernize-<BOOK>
# branch (publish.mjs --update). Books with nothing new are left as they are.
#
#   TN_MODERNIZE_DIR=... TN_MODERNIZE_LIMITS=... DOOR43_TOKEN=... scripts/tn-modernize/sweep.sh BOOK [BOOK...]
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
W="${TN_MODERNIZE_DIR:?set TN_MODERNIZE_DIR}"
SKILL="${TN_MODERNIZE_SKILL:-$HOME/repos/bp-bot/bp-assistant-skills/.claude/worktrees/tn-modernize/.claude/skills/tn-modernize}"
LOG="$W/logs/run.log"
say() { echo "[$(date -u +%FT%TZ)] sweep: $*" | tee -a "$LOG"; }
[ -f "$W/run.env" ] && { set -a; . "$W/run.env"; set +a; }
for B in "$@"; do
  for try in 1 2 3; do
    TN_MODERNIZE_DIR="$W" node "$HERE/rewrite.mjs" --skill "$SKILL" --model deepseek/deepseek-v4-pro --judge both --primary jev \
      --batch 10 --limits "${TN_MODERNIZE_LIMITS:?}" --stop-pct "${TN_MODERNIZE_STOP_PCT:-92}" "$B" >> "$LOG" 2>&1 && break
    say "$B rerun exited $?, try $try"; sleep 60
  done
  TN_MODERNIZE_DIR="$W" node "$HERE/publish.mjs" --branch "tn-modernize-$B" --update "$B" >> "$LOG" 2>&1 \
    && say "$B swept" || say "$B update FAILED (see above)"
done
say "sweep done: $*"
