import { test } from "node:test";
import assert from "node:assert/strict";
import twilio from "twilio";
import { computeSignature, validateSignature } from "../src/lib/twilio.js";

const token = "12345";

test("signature matches the official Twilio SDK for form webhooks", () => {
  const url = "https://abc.execute-api.us-east-1.amazonaws.com/twilio/voice";
  const params = { CallSid: "CA123", From: "+6591234567", To: "+15005550006", Caller: "+6591234567" };
  const ours = computeSignature(token, url, params);
  const theirs = twilio.getExpectedTwilioSignature(token, url, params);
  assert.equal(ours, theirs);
  assert.ok(twilio.validateRequest(token, ours, url, params));
  assert.ok(validateSignature(token, theirs, url, params));
});

test("signature over a wss:// URL with no params (ConversationRelay handshake)", () => {
  const url = "wss://abc.execute-api.us-east-1.amazonaws.com/dev";
  const sig = twilio.getExpectedTwilioSignature(token, url, {});
  assert.ok(validateSignature(token, sig, url));
});

test("rejects tampered params, wrong URL and missing signature", () => {
  const url = "https://x.example.com/twilio/sms";
  const sig = computeSignature(token, url, { Body: "TRUST" });
  assert.equal(validateSignature(token, sig, url, { Body: "BLOCK" }), false);
  assert.equal(validateSignature(token, sig, "https://x.example.com/other", { Body: "TRUST" }), false);
  assert.equal(validateSignature(token, undefined, url, { Body: "TRUST" }), false);
  assert.equal(validateSignature("", sig, url, { Body: "TRUST" }), false);
});
