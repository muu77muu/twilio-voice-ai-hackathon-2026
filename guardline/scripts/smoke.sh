#!/usr/bin/env bash
# Post-deploy smoke test: webhooks reject unsigned requests, dashboard is token-protected and serving.
set -euo pipefail
: "${VOICE_URL:?missing}" "${DASHBOARD_URL:?missing}"

check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1 ($3)"; else echo "FAIL $1: expected $2, got $3"; exit 1; fi
}

code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -d 'From=%2B10000000000' "$VOICE_URL")
check "voice webhook rejects unsigned request" 403 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer wrong" "$DASHBOARD_URL/data")
check "dashboard data rejects bad token" 401 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${VOICE_URL%/voice}/verify?step=start&id=x")
check "verify webhook rejects unsigned request" 403 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$DASHBOARD_URL/data?token=x")
check "dashboard data refuses a token in the query string" 400 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$DASHBOARD_URL?token=x")
check "dashboard page refuses a token in the query string" 400 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' "$DASHBOARD_URL")
check "dashboard serves page" 200 "$code"

if curl -s -D - -o /dev/null "$DASHBOARD_URL" | grep -qi "^content-security-policy:.*frame-ancestors 'none'"; then
  echo "ok   dashboard sends a strict Content-Security-Policy"
else
  echo "FAIL dashboard is missing its Content-Security-Policy"; exit 1
fi

if [ -n "${DASHBOARD_TOKEN:-}" ]; then
  body=$(curl -s -H "Authorization: Bearer $DASHBOARD_TOKEN" "$DASHBOARD_URL/data")
  echo "$body" | jq -e '.calls | type == "array"' >/dev/null && echo "ok   dashboard data JSON"
  echo "$body" | jq -e '.member != null' >/dev/null && echo "ok   demo member seeded" || echo "warn demo member not found (check DEFAULT_MEMBER_ID / seed)"
fi
