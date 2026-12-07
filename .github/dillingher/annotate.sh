#!/usr/bin/env bash
# Emit the tail of a captured log as GitHub check-run annotations.
#
# Why: in this environment Actions logs are not retrievable (the log storage host
# is unreachable), but annotations are served by api.github.com and ARE readable.
# Every failure therefore gets surfaced as an annotation instead of disappearing.
#
# Usage:  <command> 2>&1 | tee /tmp/step.log ; .github/dillingher/annotate.sh /tmp/step.log <title>
set -uo pipefail

log_file="${1:-/tmp/step.log}"
title="${2:-step}"
lines="${3:-8}"

escape() {
  printf '%s' "$1" | sed -e 's/%/%25/g' -e 's/\r/%0D/g' | head -c 4000
}

if [ ! -f "$log_file" ]; then
  echo "::error title=${title}::log file ${log_file} not found"
  exit 0
fi

# Emit the most relevant lines: explicit errors first, then the tail.
grep -iE 'error|fatal|failed|traceback|exception|not found|refus|denied|invalid' "$log_file" | tail -n "$lines" | while IFS= read -r line; do
  [ -z "$line" ] && continue
  echo "::error title=$(escape "$title")::$(escape "$line")"
done

tail -n "$lines" "$log_file" | while IFS= read -r line; do
  [ -z "$line" ] && continue
  echo "::notice title=$(escape "$title")::$(escape "$line")"
done
