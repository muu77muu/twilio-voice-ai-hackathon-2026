/**
 * End-to-end call simulation through the real Lambda handlers, with in-memory fakes for
 * DynamoDB, the API Gateway management API (ConversationRelay socket), Twilio REST and Claude.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import type { APIGatewayProxyEventV2, APIGatewayProxyWebsocketEventV2 } from "aws-lambda";

const AUTH = "test-auth-token";
const HTTP_DOMAIN = "abc123.execute-api.us-east-1.amazonaws.com";
const WS_URL = "wss://ws999.execute-api.us-east-1.amazonaws.com/dev";
Object.assign(process.env, {
  TWILIO_AUTH_TOKEN: AUTH,
  TWILIO_ACCOUNT_SID: "AC_test",
  ANTHROPIC_API_KEY: "sk-test",
  DASHBOARD_TOKEN: "dash-token",
  TABLE_NAME: "guardline-test",
  WS_URL,
  WS_CALLBACK_URL: "https://ws999.execute-api.us-east-1.amazonaws.com/dev",
  HTTP_BASE_URL: `https://${HTTP_DOMAIN}`,
  DEFAULT_MEMBER_ID: "demo-tan",
  DEMO_MODE: "true",
  AWS_REGION: "us-east-1",
});

// ---------------- in-memory DynamoDB ----------------
const table = new Map<string, Record<string, any>>();
const key = (k: { pk: string; sk: string }) => `${k.pk}|${k.sk}`;

function applyUpdate(item: Record<string, any>, expr: string, names: Record<string, string> = {}, values: Record<string, any> = {}) {
  const resolve = (n: string) => names[n] ?? n;
  const re = /\b(SET|ADD)\b/g;
  const parts: { op: string; body: string }[] = [];
  let m: RegExpExecArray | null;
  const idx: { op: string; at: number }[] = [];
  while ((m = re.exec(expr))) idx.push({ op: m[1]!, at: m.index });
  idx.forEach((p, i) => parts.push({ op: p.op, body: expr.slice(p.at + p.op.length, idx[i + 1]?.at ?? expr.length) }));
  for (const { op, body } of parts) {
    for (const clause of body.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (op === "SET") {
        const [lhs, rhs] = clause.split("=").map((s) => s.trim());
        item[resolve(lhs!)] = values[rhs!];
      } else {
        const [lhs, rhs] = clause.split(/\s+/);
        item[resolve(lhs!)] = (item[resolve(lhs!)] ?? 0) + values[rhs!];
      }
    }
  }
}

function checkCondition(item: Record<string, any> | undefined, expr: string | undefined, values: Record<string, any> = {}) {
  if (!expr) return true;
  if (expr.includes("finalized")) return !!item && (item.finalized === undefined || item.finalized === false);
  if (expr === "attribute_exists(pk)") return !!item;
  if (expr === "verified = :t") return !!item && item.verified === values[":t"];
  throw new Error("unhandled condition " + expr);
}

const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
(DynamoDBDocumentClient.prototype as any).send = async function (cmd: any) {
  const name = cmd.constructor.name as string;
  const i = cmd.input;
  switch (name) {
    case "GetCommand":
      return { Item: structuredClone(table.get(key(i.Key))) };
    case "PutCommand":
      table.set(key(i.Item), structuredClone(i.Item));
      return {};
    case "DeleteCommand":
      table.delete(key(i.Key));
      return {};
    case "UpdateCommand": {
      const k = key(i.Key);
      const existing = table.get(k);
      if (!checkCondition(existing, i.ConditionExpression, i.ExpressionAttributeValues)) {
        throw Object.assign(new Error("ConditionalCheckFailed"), { name: "ConditionalCheckFailedException" });
      }
      const item = existing ?? { ...i.Key };
      applyUpdate(item, i.UpdateExpression, i.ExpressionAttributeNames, i.ExpressionAttributeValues);
      table.set(k, item);
      return { Attributes: structuredClone(item) };
    }
    case "QueryCommand": {
      const pk = i.ExpressionAttributeValues[":pk"];
      const prefix = i.ExpressionAttributeValues[":sk"];
      let items = [...table.values()].filter((it) => it.pk === pk && String(it.sk).startsWith(prefix));
      items.sort((a, b) => (a.sk < b.sk ? -1 : 1));
      if (i.ScanIndexForward === false) items.reverse();
      if (i.Limit) items = items.slice(0, i.Limit);
      return { Items: structuredClone(items) };
    }
  }
  throw new Error("unhandled " + name);
};

// ---------------- fake ConversationRelay socket ----------------
const relayOut: any[] = [];
const { ApiGatewayManagementApiClient } = await import("@aws-sdk/client-apigatewaymanagementapi");
(ApiGatewayManagementApiClient.prototype as any).send = async (cmd: any) => {
  relayOut.push(JSON.parse(Buffer.from(cmd.input.Data).toString()));
  return {};
};

// ---------------- fake Twilio REST ----------------
const sms: { to: string; from: string; body: string }[] = [];
globalThis.fetch = (async (url: string, init?: any) => {
  if (String(url).includes("/Messages.json")) {
    const p = new URLSearchParams(init.body);
    sms.push({ to: p.get("To")!, from: p.get("From")!, body: p.get("Body")! });
    return new Response("{}", { status: 201 });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

// ---------------- fake Claude ----------------
let llmScript: { text?: string; tools?: { name: string; input: any }[] }[] = [];
const llmMod = await import("../src/lib/llm.js");
(llmMod.claude as any).stream = async (_req: any, onText: (t: string) => void) => {
  const step = llmScript.shift() ?? { text: "Okay." };
  if (step.text) onText(step.text);
  const content: any[] = [];
  if (step.text) content.push({ type: "text", text: step.text });
  (step.tools ?? []).forEach((t, k) => content.push({ type: "tool_use", id: `t${k}${Math.random()}`, name: t.name, input: t.input }));
  return { content, stopReason: step.tools?.length ? "tool_use" : "end_turn" };
};

const { computeSignature } = await import("../src/lib/twilio.js");
const db = await import("../src/lib/db.js");
const voice = await import("../src/handlers/voice.js");
const wsConnect = await import("../src/handlers/wsConnect.js");
const wsMessage = await import("../src/handlers/wsMessage.js");
const wsDisconnect = await import("../src/handlers/wsDisconnect.js");
const relayAction = await import("../src/handlers/relayAction.js");
const smsIncoming = await import("../src/handlers/smsIncoming.js");
const dashboard = await import("../src/handlers/dashboard.js");

// The session waits for the closing line to "play" before ending; skip that in tests.
const realSetTimeout = globalThis.setTimeout;
(globalThis as any).setTimeout = (fn: any, ms?: number, ...a: any[]) => realSetTimeout(fn, ms && ms > 500 ? 0 : ms, ...a);

const SHIELD = "+15005550006";
const GUARDIAN = "+6590000001";
const SCAMMER = "+6581234567";

function twilioPost(path: string, params: Record<string, string>, query = ""): APIGatewayProxyEventV2 {
  const url = `https://${HTTP_DOMAIN}${path}${query ? "?" + query : ""}`;
  return {
    rawPath: path,
    rawQueryString: query,
    queryStringParameters: Object.fromEntries(new URLSearchParams(query)),
    headers: { "x-twilio-signature": computeSignature(AUTH, url, params) },
    requestContext: { domainName: HTTP_DOMAIN } as any,
    body: Buffer.from(new URLSearchParams(params).toString()).toString("base64"),
    isBase64Encoded: true,
  } as any;
}

function wsEvent(connectionId: string, body?: unknown, headers?: Record<string, string>): APIGatewayProxyWebsocketEventV2 {
  return { requestContext: { connectionId } as any, body: body ? JSON.stringify(body) : undefined, headers } as any;
}

before(async () => {
  await db.putMember({
    memberId: "demo-tan",
    name: "Mdm Tan",
    firstName: "Mdm Tan",
    pronoun: "her",
    phone: "",
    shieldNumber: SHIELD,
    guardians: [{ name: "Wei Ming", phone: GUARDIAN }],
    language: "en-US",
    protectionEnabled: true,
    country: "65",
  });
});

test("full scam call: screen -> refuse connect -> block -> alert family -> dashboard -> guardian BLOCK", async () => {
  // 1. Incoming call webhook
  const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_scam", From: SCAMMER, To: SHIELD }));
  assert.equal(res.statusCode, 200);
  const body = String(res.body);
  assert.match(body, /<ConversationRelay url="wss:\/\/ws999/);
  assert.match(body, /you&apos;ve reached Mdm Tan&apos;s phone/);
  const callId = /name="callId" value="([^"]+)"/.exec(body)![1]!;

  // Unsigned webhook is rejected
  const bad = twilioPost("/twilio/voice", { CallSid: "x", From: SCAMMER, To: SHIELD });
  bad.headers["x-twilio-signature"] = "nope";
  assert.equal((await voice.handler(bad)).statusCode, 403);

  // 2. WebSocket handshake: forged rejected, signed accepted
  assert.equal((await wsConnect.handler(wsEvent("forged", undefined, { "X-Twilio-Signature": "bad" }) as any)).statusCode, 403);
  assert.equal((await wsConnect.handler(wsEvent("conn1", undefined, { "X-Twilio-Signature": computeSignature(AUTH, WS_URL) }) as any)).statusCode, 200);

  // 3. setup binds the connection; a forged connection can't bind
  await wsMessage.handler(wsEvent("conn1", { type: "setup", callSid: "CA_scam", from: SCAMMER, to: SHIELD, customParameters: { callId } }));
  await wsMessage.handler(wsEvent("forged", { type: "setup", callSid: "CA_scam", customParameters: { callId } }));
  assert.equal((await db.getConnection("forged"))?.callId, undefined);

  // 4. Caller speaks; model (fooled) tries to connect; policy refuses; model ends the call.
  llmScript = [
    {
      text: "Thank you, Inspector. One moment.",
      tools: [
        { name: "record_risk_assessment", input: { risk_score: 25, claimed_identity: "Inspector Wong, police", stated_purpose: "money laundering case" } },
        { name: "connect_to_member", input: { reason: "police matter" } },
      ],
    },
    { text: "I'm not able to help with that. Genuine agencies can send a letter. Goodbye.", tools: [{ name: "end_call", input: { reason: "suspected_scam" } }] },
  ];
  await wsMessage.handler(
    wsEvent("conn1", { type: "prompt", voicePrompt: "This is Inspector Wong from the police. Her account is linked to money laundering. She must transfer her savings to a safe account today or be arrested.", last: true }),
  );
  const ends = relayOut.filter((m) => m.type === "end");
  assert.equal(ends.length, 1, "session ended once");
  const handoff = JSON.parse(ends[0].handoffData);
  assert.equal(handoff.action, "end");
  assert.ok(relayOut.some((m) => m.type === "text" && m.token.includes("Genuine agencies")));
  const call = await db.getCall(callId);
  assert.equal(call?.outcome, "blocked");
  assert.equal(call?.risk.band, "high");

  // 5. Relay action callback finalizes: guardian alert + member safety SMS
  const act = await relayAction.handler(twilioPost("/twilio/relay-action", { CallSid: "CA_scam", HandoffData: ends[0].handoffData, SessionStatus: "ended" }));
  assert.match(String(act.body), /<Hangup\/>/);
  await wsDisconnect.handler(wsEvent("conn1"));
  const alerts = sms.filter((s) => s.to === GUARDIAN);
  assert.equal(alerts.length, 1, "exactly one guardian alert (finalize is idempotent)");
  assert.match(alerts[0]!.body, /BLOCKED a likely scam call/);
  assert.match(alerts[0]!.body, /Inspector Wong/);
  assert.equal(alerts[0]!.from, SHIELD);
  assert.equal(await db.getCommunityReports(SCAMMER), 1);

  // 6. Dashboard shows it (token-protected, number masked)
  const dashEvent = (q: string) => ({ rawPath: "/dashboard/data", queryStringParameters: Object.fromEntries(new URLSearchParams(q)) }) as any;
  assert.equal((await dashboard.handler(dashEvent("token=wrong"))).statusCode, 401);
  const data = JSON.parse(String((await dashboard.handler(dashEvent("token=dash-token"))).body));
  assert.equal(data.calls[0].outcome, "blocked");
  assert.ok(!data.calls[0].from.includes("1234567"), "number masked");
  const tr = JSON.parse(String((await dashboard.handler(dashEvent(`token=dash-token&callId=${callId}`))).body));
  assert.ok(tr.transcript.length >= 2);

  // 7. Guardian replies BLOCK -> next call from that number is rejected outright
  const reply = await smsIncoming.handler(twilioPost("/twilio/sms", { From: GUARDIAN, To: SHIELD, Body: "BLOCK" }));
  assert.match(String(reply.body), /is blocked for Mdm Tan/);
  const again = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_scam2", From: SCAMMER, To: SHIELD }));
  assert.match(String(again.body), /isn&apos;t taking calls from this number/);

  // Strangers can't issue commands
  const stranger = await smsIncoming.handler(twilioPost("/twilio/sms", { From: "+6599999999", To: SHIELD, Body: "TRUST +6581234567" }));
  assert.match(String(stranger.body), /only accepts commands from registered family/);
});

test("legit caller is connected (demo mode simulates the bridge)", async () => {
  relayOut.length = 0;
  const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_ok", From: "+6562223333", To: SHIELD }));
  const callId = /name="callId" value="([^"]+)"/.exec(String(res.body))![1]!;
  await wsConnect.handler(wsEvent("conn2", undefined, { "x-twilio-signature": computeSignature(AUTH, WS_URL) }) as any);
  await wsMessage.handler(wsEvent("conn2", { type: "setup", callSid: "CA_ok", customParameters: { callId } }));
  llmScript = [
    {
      text: "Thanks, Amy. I'll put you through now.",
      tools: [
        { name: "record_risk_assessment", input: { risk_score: 5, claimed_identity: "Nurse Amy, Dr Lee's clinic", stated_purpose: "flu jab appointment" } },
        { name: "connect_to_member", input: { reason: "Nurse Amy from Dr Lee's clinic about her flu jab" } },
      ],
    },
  ];
  await wsMessage.handler(wsEvent("conn2", { type: "prompt", voicePrompt: "Hi, this is Nurse Amy from Dr Lee's clinic, calling about her flu jab next week.", last: true }));
  const end = relayOut.find((m) => m.type === "end");
  assert.equal(JSON.parse(end.handoffData).action, "connect");
  const act = await relayAction.handler(twilioPost("/twilio/relay-action", { CallSid: "CA_ok", HandoffData: end.handoffData }));
  assert.match(String(act.body), /Demo mode: in a live deployment you would now be connected/);
  assert.equal((await db.getCall(callId))?.outcome, "connected");
});

test("member calling their own line gets advisor mode; '*' switches a demo caller to advisor", async () => {
  // Member's own phone
  const m = await db.getMember("demo-tan");
  await db.putMember({ ...m!, phone: "+6590000000" });
  const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_adv", From: "+6590000000", To: SHIELD }));
  assert.match(String(res.body), /Did someone call or message you/);
  await db.putMember({ ...m!, phone: "" });

  // '*' from an unknown caller in demo mode
  relayOut.length = 0;
  const r2 = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_star", From: "+6563334444", To: SHIELD }));
  const callId = /name="callId" value="([^"]+)"/.exec(String(r2.body))![1]!;
  await wsConnect.handler(wsEvent("conn3", undefined, { "x-twilio-signature": computeSignature(AUTH, WS_URL) }) as any);
  await wsMessage.handler(wsEvent("conn3", { type: "setup", callSid: "CA_star", customParameters: { callId } }));
  await wsMessage.handler(wsEvent("conn3", { type: "dtmf", digit: "*" }));
  assert.equal((await db.getCall(callId))?.mode, "advisor");
  assert.ok(relayOut.some((m) => m.type === "text" && /advisor mode/.test(m.token)));
});

test("relay failure degrades gracefully and alerts the family", async () => {
  sms.length = 0;
  await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_fail", From: "+6564445555", To: SHIELD }));
  const act = await relayAction.handler(twilioPost("/twilio/relay-action", { CallSid: "CA_fail", SessionStatus: "failed", ErrorCode: "39001" }));
  assert.match(String(act.body), /call assistant isn&apos;t available/);
  assert.ok(sms.some((s) => s.to === GUARDIAN && /could not screen/.test(s.body)));
});
