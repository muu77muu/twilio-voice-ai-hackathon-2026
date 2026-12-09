#!/usr/bin/env bash
# Points an existing Twilio number at the Guardline webhooks (wire) or detaches it (unwire).
# The number itself is never bought or released here, so a destroy never loses the number
# judges have been given.
#
#   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER   (always)
#   VOICE_URL, SMS_URL                                           (wire only)
set -euo pipefail

MODE="${1:-wire}"
: "${TWILIO_ACCOUNT_SID:?missing}" "${TWILIO_AUTH_TOKEN:?missing}" "${TWILIO_PHONE_NUMBER:?missing}"
API="https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}"
AUTH="${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}"

SID=$(curl -fsS -u "$AUTH" -G "$API/IncomingPhoneNumbers.json" \
  --data-urlencode "PhoneNumber=${TWILIO_PHONE_NUMBER}" | jq -r '.incoming_phone_numbers[0].sid // empty')
if [ -z "$SID" ]; then
  echo "Number ${TWILIO_PHONE_NUMBER} not found in this Twilio account" >&2
  exit 1
fi

case "$MODE" in
  wire)
    : "${VOICE_URL:?missing}" "${SMS_URL:?missing}"
    # Clearing VoiceApplicationSid makes sure VoiceUrl is actually used.
    curl -fsS -u "$AUTH" -X POST "$API/IncomingPhoneNumbers/$SID.json" \
      --data-urlencode "VoiceApplicationSid=" \
      --data-urlencode "VoiceUrl=${VOICE_URL}" \
      --data-urlencode "VoiceMethod=POST" \
      --data-urlencode "SmsUrl=${SMS_URL}" \
      --data-urlencode "SmsMethod=POST" -o /dev/null
    echo "Wired ${TWILIO_PHONE_NUMBER} -> ${VOICE_URL}"
    ;;
  unwire)
    curl -fsS -u "$AUTH" -X POST "$API/IncomingPhoneNumbers/$SID.json" \
      --data-urlencode "VoiceUrl=" \
      --data-urlencode "SmsUrl=" -o /dev/null
    echo "Unwired ${TWILIO_PHONE_NUMBER}"
    ;;
  *)
    echo "usage: $0 wire|unwire" >&2
    exit 2
    ;;
esac
