#!/usr/bin/env bash
# Post-deploy smoke test: webhooks reject unsigned requests, dashboard is token-protected and serving.
set -euo pipefail
: "${VOICE_URL:?missing}" "${DASHBOARD_URL:?missing}"

check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1 ($3)"; else echo "FAIL $1: expected $2, got $3"; exit 1; fi
}

code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -d 'From=%2B10000000000' "$VOICE_URL")
check "voice webhook rejects unsigned request" 403 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$DASHBOARD_URL?token=wrong")
check "dashboard rejects bad token" 401 "$code"

if [ -n "${DASHBOARD_TOKEN:-}" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' "$DASHBOARD_URL?token=$DASHBOARD_TOKEN")
  check "dashboard serves page" 200 "$code"
  body=$(curl -s "$DASHBOARD_URL/data?token=$DASHBOARD_TOKEN")
  echo "$body" | jq -e '.calls | type == "array"' >/dev/null && echo "ok   dashboard data JSON"
  echo "$body" | jq -e '.member != null' >/dev/null && echo "ok   demo member seeded" || echo "warn demo member not found (check DEFAULT_MEMBER_ID / seed)"
fi
