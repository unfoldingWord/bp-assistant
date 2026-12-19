#!/usr/bin/env bash
# run-all.sh: rewrite books one after another, restart after a stop, and publish
# each finished book to its own Door43 branch, tn-modernize-<BOOK>.
#
#   TN_MODERNIZE_DIR=~/.local/state/tn-modernize-run scripts/tn-modernize/run-all.sh BOOK [BOOK...]
#
# Per book:
#   1. extract.mjs once, then keep only the target rows: old rows last really
#      changed before $CUTOFF (age-survey rows.csv) that are not listed in
#      $TN_MODERNIZE_DIR/exclude-ids.txt ("BOOK ID" lines: rows a reviewed branch
#      already changed).
#   2. rewrite.mjs until it exits 0. Exit 3 (a batch failed, or funds ran out
#      and the wait ended) restarts after 2 minutes; the weekly budget guard
#      waits an hour, the five-hour limit waits for its reset; anything else restarts after 5 minutes. A book that keeps
#      failing ($MAX_TRIES starts) stops the loop.
#   3. publish.mjs --branch tn-modernize-<BOOK>, unless that branch is already
#      on Door43. A failed publish is logged and the loop goes on.
#
# Before every start the loop re-reads $TN_MODERNIZE_DIR/run.env, so settings
# such as TN_MODERNIZE_OR_ORDER can change mid-run (the change applies from the
# next start; kill the node process to apply it now; finished rows are kept).
# Create $TN_MODERNIZE_DIR/STOP to end the loop before its next start.
# Several copies may run at once. Two lists may share books if one runs them in
# the opposite order: a per-book lock in rewrite.mjs (exit 4) keeps them apart.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
W="${TN_MODERNIZE_DIR:?set TN_MODERNIZE_DIR}"
SRC="${TN_MODERNIZE_SRC:-$HOME/.local/state/tn-modernize}"
SKILL="${TN_MODERNIZE_SKILL:-$HOME/repos/bp-bot/bp-assistant-skills/.claude/worktrees/tn-modernize/.claude/skills/tn-modernize}"
ROWS="${TN_MODERNIZE_ROWS:-$SRC/age-survey/rows.csv}"
CUTOFF="${TN_MODERNIZE_CUTOFF:-2024-10-01}"
LIMITS="${TN_MODERNIZE_LIMITS:?set TN_MODERNIZE_LIMITS to the Claude rate-limits file}"
MAX_TRIES="${TN_MODERNIZE_MAX_TRIES:-30}"
LOG="$W/logs/run.log"
mkdir -p "$W/logs"
say() { echo "[$(date -u +%FT%TZ)] loop: $*" | tee -a "$LOG"; }

prepare() { # $1 = BOOK
  local B="$1" D="$W/output/modernize/$1"
  [ -f "$D/candidates.all.jsonl" ] && return 0
  TN_MODERNIZE_DIR="$W" node "$HERE/extract.mjs" --tn "$SRC/reviewed-branch/en_tn" --ult "$SRC/src/en_ult" --twl "$SRC/src/en_twl" "$B" >> "$LOG" 2>&1 || return 1
  python3 -I - "$B" "$D" "$ROWS" "$CUTOFF" "$W/exclude-ids.txt" >> "$LOG" 2>&1 <<'EOF'
import csv, json, os, sys
B, D, rows, cutoff, excl = sys.argv[1:]
keep = {r['ID'] for r in csv.DictReader(open(rows)) if r['book'] == B and r['class'] == 'old' and r['last_change_date'] < cutoff}
skip = set()
if os.path.exists(excl):
    skip = {l.split()[1] for l in open(excl) if l.split()[:1] == [B]}
C = [json.loads(l) for l in open(D + '/candidates.jsonl')]
out = [c for c in C if c['status'] != 'candidate' or (c['ID'] in keep and c['ID'] not in skip)]
n = sum(1 for c in out if c['status'] == 'candidate')
print(f"{B}: target {len(keep)}, reviewed-branch rows left out {len(keep & skip)}, candidates after filter {n} (of {sum(1 for c in C if c['status'] == 'candidate')})")
os.rename(D + '/candidates.jsonl', D + '/candidates.all.jsonl')
open(D + '/candidates.jsonl', 'w').write(''.join(json.dumps(c, ensure_ascii=False) + '\n' for c in out))
EOF
}

rewrite() { # $1 = BOOK; returns 0 when the book is done
  local B="$1" tries=0 code
  while :; do
    [ -f "$W/STOP" ] && { say "STOP file found, ending before $B"; exit 0; }
    tries=$((tries + 1))
    [ "$tries" -gt "$MAX_TRIES" ] && { say "$B failed $MAX_TRIES starts, ending the loop"; exit 1; }
    # shellcheck disable=SC1091
    [ -f "$W/run.env" ] && { set -a; . "$W/run.env"; set +a; }
    say "$B start $tries (code $(git -C "$HERE" rev-parse --short HEAD), prompt $(git -C "$SKILL" rev-parse --short HEAD), order ${TN_MODERNIZE_OR_ORDER:-price})"
    TN_MODERNIZE_DIR="$W" node "$HERE/rewrite.mjs" --skill "$SKILL" --model deepseek/deepseek-v4-pro --judge both --primary jev \
      --batch 10 --limits "$LIMITS" --stop-pct "${TN_MODERNIZE_STOP_PCT:-65}" "$B" >> "$LOG" 2>&1
    code=$?
    [ "$code" -eq 0 ] && { say "$B done"; return 0; }
    # Exit 4: another worker holds this book. Workers meet like this only where
    # one list runs forward and another backward, so this worker is finished.
    [ "$code" -eq 4 ] && { say "$B belongs to another worker, ending this worker"; exit 0; }
    # Near the Claude five-hour limit the Haiku checks fail: wait for its reset, without counting a try.
    local wait5
    wait5=$(python3 -I -c 'import json,sys,time; f=json.load(open(sys.argv[1]))["rate_limits"].get("five_hour") or {}; print(max(0,int(f.get("resets_at",0)-time.time()))+60 if f.get("used_percentage",0)>=90 else 0)' "$LIMITS" 2>/dev/null || echo 0)
    if [ "${wait5:-0}" -gt 0 ]; then say "$B stopped near the Claude five-hour limit, waiting $((wait5 / 60)) minutes"; tries=$((tries - 1)); sleep "$wait5"
    elif [ "$code" -eq 3 ]; then say "$B stopped (exit 3), restarting in 2 minutes"; sleep 120
    elif tail -n 30 "$LOG" | grep -q 'budget guard: weekly usage'; then say "$B paused by the weekly budget guard, retrying in 1 hour"; tries=$((tries - 1)); sleep 3600
    else say "$B exited $code, restarting in 5 minutes"; sleep 300
    fi
  done
}

publish() { # $1 = BOOK
  local B="$1" br="tn-modernize-$1"
  exec 9>"$W/publish.lock"; flock 9   # one publish at a time, and the branch check inside the turn
  if [ "$(curl -s -o /dev/null -w '%{http_code}' "https://git.door43.org/api/v1/repos/unfoldingWord/en_tn/branches/$br")" = 200 ]; then
    say "$br already on Door43, not publishing again"; flock -u 9; return 0
  fi
  # Workers running side by side share one en_tn clone for publishing.
  TN_MODERNIZE_DIR="$W" node "$HERE/publish.mjs" --branch "$br" "$B" >> "$LOG" 2>&1 && say "$br published" || say "$br publish FAILED (see above)"
  flock -u 9
}

for B in "$@"; do
  prepare "$B" || { say "$B extract failed, skipping"; continue; }
  rewrite "$B" && publish "$B"
done
say "all books done: $*"
