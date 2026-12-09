import { test } from "node:test";
import assert from "node:assert/strict";
import * as twiml from "../src/lib/twiml.js";

test("escapes XML in Say and attributes", () => {
  const x = twiml.response(twiml.say(`Tom & "Jerry" <script>`));
  assert.ok(x.includes("Tom &amp; &quot;Jerry&quot; &lt;script&gt;"));
});

test("ConversationRelay TwiML has action, url, greeting and parameters", () => {
  const x = twiml.response(
    twiml.conversationRelay({
      wsUrl: "wss://abc/dev",
      actionUrl: "https://abc/twilio/relay-action",
      welcomeGreeting: "Hello, you've reached Mdm Tan's phone.",
      language: "en-US",
      extraLanguages: ["en-US", "zh-CN"],
      parameters: { callId: "c-1" },
    }),
  );
  assert.match(x, /<Connect action="https:\/\/abc\/twilio\/relay-action">/);
  assert.match(x, /<ConversationRelay url="wss:\/\/abc\/dev"/);
  assert.match(x, /welcomeGreeting="Hello, you&apos;ve reached Mdm Tan&apos;s phone."/);
  assert.match(x, /interruptible="any"/);
  assert.match(x, /<Language code="zh-CN"\/>/);
  assert.ok(!x.includes('<Language code="en-US"'));
  assert.match(x, /<Parameter name="callId" value="c-1"\/>/);
  assert.ok(!x.includes("ttsProvider=")); // empty attributes omitted
});

test("Dial with whisper URL", () => {
  const x = twiml.dial({ number: "+6591234567", callerId: "+15005550006", whisperUrl: "https://a/b?step=whisper&callId=1" });
  assert.match(x, /<Number url="https:\/\/a\/b\?step=whisper&amp;callId=1">\+6591234567<\/Number>/);
});
