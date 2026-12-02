#!/usr/bin/env bash
# Smoke test for `alchemy dev` on Sproutboat's engine. Start the stack first (`bun alchemy dev`), then:
#
#   bash test/smoke.sh                       # http://localhost:8787
#   URL=http://localhost:9000 bash test/smoke.sh
#
# Covers a var and a secret, KV, D1, a queue producer and consumer, and a Durable Object. Exits non-zero on the first failure.
set -euo pipefail

URL="${URL:-http://localhost:8787}"
stamp="$(date +%s)"
failed=0

ok() { printf '  ok    %s\n' "$1"; }
bad() { printf '  FAIL  %s\n' "$1"; failed=1; }

# check <name> <expected substring> <actual>
check() {
  if [[ "$3" == *"$2"* ]]; then ok "$1"; else bad "$1 (wanted '$2', got '$3')"; fi
}

# until <name> <expected substring> <seconds> <curl args...>: poll until the body contains the text
until_contains() {
  local name="$1" want="$2" seconds="$3"
  shift 3
  local body="" i
  for ((i = 0; i < seconds * 2; i++)); do
    body="$(curl -fsS "$@" 2>/dev/null || true)"
    if [[ "$body" == *"$want"* ]]; then ok "$name"; return; fi
    sleep 0.5
  done
  bad "$name (wanted '$want', last body '$body')"
}

echo "smoke: $URL"

until_contains "the Worker answers" '"greeting"' 60 "$URL/"
root="$(curl -fsS "$URL/")"
check "var GREETING" '"greeting":"hello from Alchemy on Sproutboat"' "$root"
check "secret SECRET is set (length)" '"secretLength":' "$root"

# KV
curl -fsS -X PUT --data "green-$stamp" "$URL/kv/color" -o /dev/null
check "KV put then get" "green-$stamp" "$(curl -fsS "$URL/kv/color")"

# D1 (the table comes from ./migrations)
curl -fsS -X POST "$URL/notes?text=note-$stamp" -o /dev/null
check "D1 insert then select" "note-$stamp" "$(curl -fsS "$URL/notes")"

# Queue producer and consumer: the queue() handler writes the job into D1
curl -fsS -X POST "$URL/jobs?text=job-$stamp" -o /dev/null
until_contains "queue message reaches the consumer" "job-$stamp" 30 "$URL/processed"

# Durable Object: two increments, then a read
first="$(curl -fsS -X POST "$URL/counter" | sed -E 's/.*"count":([0-9]+).*/\1/')"
second="$(curl -fsS -X POST "$URL/counter" | sed -E 's/.*"count":([0-9]+).*/\1/')"
if [[ "$second" -eq $((first + 1)) ]]; then ok "Durable Object counts ($first, $second)"; else bad "Durable Object counts ($first, $second)"; fi
check "Durable Object reads back" "\"count\":$second" "$(curl -fsS "$URL/counter")"

if [[ "$failed" -ne 0 ]]; then
  echo "smoke: FAILED"
  exit 1
fi
echo "smoke: all checks passed"
