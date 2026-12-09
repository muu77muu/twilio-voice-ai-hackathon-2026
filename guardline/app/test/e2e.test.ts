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
  PIN_PEPPER: "e2e-pepper-0123456789abcdef0123456789abcdef",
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
        const v = values[rhs!];
        const k = resolve(lhs!);
        item[k] = v instanceof Set ? new Set([...(item[k] ?? []), ...v]) : (item[k] ?? 0) + v;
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
const outboundCalls: Record<string, string>[] = [];
globalThis.fetch = (async (url: string, init?: any) => {
  if (String(url).includes("/Calls.json")) {
    outboundCalls.push(Object.fromEntries(new URLSearchParams(init.body)));
    return new Response(JSON.stringify({ sid: "CA_out_" + outboundCalls.length }), { status: 201 });
  }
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
const verifyCall = await import("../src/handlers/verifyCall.js");
const routing = await import("../src/lib/routing.js");
const { hashPin, sha256Hex } = await import("../src/lib/hash.js");
const PIN = "482193";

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

const PUBLIC_OLD = "+6561230000"; // member's old public number, forwarding everything to Guardline
const MEMBER_CALLS_FROM = "+6590000000";
const baseMember = {
  memberId: "demo-tan",
  name: "Mdm Tan",
  firstName: "Mdm Tan",
  pronoun: "her" as const,
  phone: "",
  callerIds: [MEMBER_CALLS_FROM],
  shieldNumber: SHIELD,
  forwardedNumbers: [PUBLIC_OLD],
  guardians: [{ name: "Wei Ming", phone: GUARDIAN }],
  language: "en-US",
  protectionEnabled: true,
  country: "65",
  dashboardTokenHash: sha256Hex("dash-token"),
  guardianPinHash: hashPin(PIN, process.env.PIN_PEPPER),
  memberPinHash: hashPin("2468", process.env.PIN_PEPPER),
};

before(async () => {
  await db.putMember(baseMember);
  await db.putOrganisation({
    slug: "harbour-bank", name: "Harbour Bank", aliases: ["Harbour"], category: "bank", officialNumber: "sim:harbour-bank",
    officialContactText: "the hotline on the back of her card", registry: true, verification: "callback", simulated: true,
  });
  await db.putOrganisation({
    slug: "real-test-bank", name: "Real Test Bank", aliases: [], category: "bank", officialNumber: "+6561112222",
    officialContactText: "6111 2222", registry: false, verification: "callback",
  });
  await db.putCaseRecord("harbour-bank", "HB-4471", "demo-tan", "replacement card");
  await db.putContact("demo-tan", { phone: "+6560000001", list: "allow", label: "Dr Lee" });
});

function connectWs(conn: string, callId: string, callSid: string) {
  return (async () => {
    await wsConnect.handler(wsEvent(conn, undefined, { "x-twilio-signature": computeSignature(AUTH, WS_URL) }) as any);
    await wsMessage.handler(wsEvent(conn, { type: "setup", callSid, customParameters: { callId } }));
  })();
}
const callIdOf = (body: unknown) => /name="callId" value="([^"]+)"/.exec(String(body))![1]!;
const dashEvent = (q: string, token?: string) =>
  ({ rawPath: "/dashboard/data", queryStringParameters: Object.fromEntries(new URLSearchParams(q)), headers: token ? { authorization: `Bearer ${token}` } : {} }) as any;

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
  assert.equal(call?.decision, "high_risk");

  // 5. Relay action callback finalizes: guardian alert + member safety SMS
  const act = await relayAction.handler(twilioPost("/twilio/relay-action", { CallSid: "CA_scam", HandoffData: ends[0].handoffData, SessionStatus: "ended" }));
  assert.match(String(act.body), /<Hangup\/>/);
  await wsDisconnect.handler(wsEvent("conn1"));
  const alerts = sms.filter((s) => s.to === GUARDIAN);
  assert.equal(alerts.length, 1, "exactly one guardian alert (finalize is idempotent)");
  assert.match(alerts[0]!.body, /BLOCKED a likely scam call/);
  assert.match(alerts[0]!.body, /Inspector Wong/);
  assert.equal(alerts[0]!.from, SHIELD);
  assert.equal(await db.getCommunityReports(SCAMMER), 1, "one distinct family");
  await db.addCommunityReport(SCAMMER, "demo-tan", 90);
  assert.equal(await db.getCommunityReports(SCAMMER), 1, "same family again doesn't inflate the count");

  // 6. Dashboard shows it (token-protected, number masked)
  assert.equal((await dashboard.handler(dashEvent("", "wrong"))).statusCode, 401);
  const data = JSON.parse(String((await dashboard.handler(dashEvent("", "dash-token"))).body));
  assert.equal(data.calls[0].outcome, "blocked");
  assert.equal(data.calls[0].decision, "high_risk");
  assert.equal(data.calls[0].score, undefined, "no fake-precision percentages on the dashboard");
  assert.ok(data.calls[0].evidence.length > 0);
  assert.ok(!data.calls[0].from.includes("1234567"), "number masked");
  const tr = JSON.parse(String((await dashboard.handler(dashEvent(`callId=${callId}`, "dash-token"))).body));
  assert.ok(tr.transcript.length >= 2);

  // 7. Guardian replies BLOCK: refused without the PIN, accepted with it
  const noPin = await smsIncoming.handler(twilioPost("/twilio/sms", { From: GUARDIAN, To: SHIELD, Body: "BLOCK" }));
  assert.match(String(noPin.body), /6-digit family PIN/);
  const reply = await smsIncoming.handler(twilioPost("/twilio/sms", { From: GUARDIAN, To: SHIELD, Body: `BLOCK ${PIN}` }));
  assert.match(String(reply.body), /is blocked for Mdm Tan/);
  const again = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_scam2", From: SCAMMER, To: SHIELD }));
  assert.match(String(again.body), /isn&apos;t taking calls from this number/);

  // Strangers can't issue commands
  const stranger = await smsIncoming.handler(twilioPost("/twilio/sms", { From: "+6599999999", To: SHIELD, Body: `TRUST +6581234567 ${PIN}` }));
  assert.match(String(stranger.body), /only accepts commands from registered family/);
});

test("legit delivery driver is connected (demo mode simulates the bridge)", async () => {
  relayOut.length = 0;
  const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_ok", From: "+6562223333", To: SHIELD }));
  const callId = callIdOf(res.body);
  await connectWs("conn2", callId, "CA_ok");
  llmScript = [
    {
      text: "Thanks, Ahmad. I'll put you through now.",
      tools: [
        { name: "record_risk_assessment", input: { risk_score: 5, claimed_identity: "Ahmad, Kopi Express", stated_purpose: "parcel delivery" } },
        { name: "connect_to_member", input: { reason: "Ahmad from Kopi Express with a parcel" } },
      ],
    },
  ];
  await wsMessage.handler(wsEvent("conn2", { type: "prompt", voicePrompt: "Hi, Ahmad from Kopi Express here, I'm downstairs with her parcel.", last: true }));
  const end = relayOut.find((m) => m.type === "end");
  assert.equal(JSON.parse(end.handoffData).action, "connect");
  const act = await relayAction.handler(twilioPost("/twilio/relay-action", { CallSid: "CA_ok", HandoffData: end.handoffData }));
  assert.match(String(act.body), /Demo mode: in a live deployment you would now be connected/);
  assert.equal((await db.getCall(callId))?.outcome, "connected");
});

test("member calling in gets advisor mode; '*' switches a demo caller to advisor", async () => {
  const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_adv", From: MEMBER_CALLS_FROM, To: SHIELD }));
  assert.match(String(res.body), /Did someone call or message you/);

  // '*' from an unknown caller in demo mode
  relayOut.length = 0;
  const r2 = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_star", From: "+6563334444", To: SHIELD }));
  const callId = callIdOf(r2.body);
  await connectWs("conn3", callId, "CA_star");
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

test("ambiguous bank caller: verification via the simulated desk resolves after the call", async () => {
  relayOut.length = 0;
  sms.length = 0;
  const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_bank", From: "+6567778888", To: SHIELD }));
  const callId = callIdOf(res.body);
  await connectWs("conn5", callId, "CA_bank");
  llmScript = [
    {
      text: "Thanks Mr Lim.",
      tools: [
        { name: "record_risk_assessment", input: { risk_score: 15, claimed_identity: "Mr Lim, Harbour Bank", organisation: "Harbour Bank", stated_purpose: "unusual card transaction" } },
        { name: "connect_to_member", input: { reason: "bank" } },
      ],
    },
    { tools: [{ name: "verify_claim", input: { organisation: "Harbour Bank", reference: "HB-9999", caller_name: "Mr Lim", claim: "unusual card transaction" } }] },
    { text: "I'll confirm with Harbour Bank on their official line. Goodbye.", tools: [{ name: "end_call", input: { reason: "verification_started" } }] },
  ];
  await wsMessage.handler(wsEvent("conn5", { type: "prompt", voicePrompt: "Hello, Mr Lim from Harbour Bank about an unusual transaction on her card, reference HB 9999.", last: true }));
  const end = relayOut.find((m) => m.type === "end");
  assert.ok(end, "session ended");
  await relayAction.handler(twilioPost("/twilio/relay-action", { CallSid: "CA_bank", HandoffData: end.handoffData }));

  const call = await db.getCall(callId);
  assert.equal(call?.outcome, "verifying");
  assert.equal(call?.verification?.status, "denied", "simulated desk has no record of HB-9999");
  assert.equal(call?.decision, "high_risk");
  assert.ok(sms.some((s) => s.to === GUARDIAN && /did NOT call/.test(s.body) && /simulated/.test(s.body)));
  assert.equal(outboundCalls.length, 0, "simulated desk places no real call");
  const data = JSON.parse(String((await dashboard.handler(dashEvent("", "dash-token"))).body));
  const ref = data.calls.find((c: any) => c.callId === callId);
  assert.equal(ref.verification.status, "denied");
});

test("real official number: Guardline phones the organisation and records its keypress", async () => {
  relayOut.length = 0;
  sms.length = 0;
  const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_real", From: "+6568889999", To: SHIELD }));
  const callId = callIdOf(res.body);
  await connectWs("conn6", callId, "CA_real");
  llmScript = [
    { tools: [{ name: "verify_claim", input: { organisation: "Real Test Bank", caller_name: "Ms Tay", claim: "card renewal" } }] },
    { text: "We'll verify with Real Test Bank. Goodbye.", tools: [{ name: "end_call", input: { reason: "verification_started" } }] },
  ];
  await wsMessage.handler(wsEvent("conn6", { type: "prompt", voicePrompt: "Ms Tay from Real Test Bank about her card renewal.", last: true }));
  const end = relayOut.find((m) => m.type === "end");
  await relayAction.handler(twilioPost("/twilio/relay-action", { CallSid: "CA_real", HandoffData: end.handoffData }));

  assert.equal(outboundCalls.length, 1);
  assert.equal(outboundCalls[0]!.To, "+6561112222", "dials the OFFICIAL number from the directory");
  assert.equal(outboundCalls[0]!.From, SHIELD);
  const id = new URL(outboundCalls[0]!.Url!).searchParams.get("id")!;
  assert.equal((await db.getCall(callId))?.verification?.status, "calling");

  const start = await verifyCall.handler(twilioPost("/twilio/verify", {}, `step=start&id=${id}`));
  assert.match(String(start.body), /<Gather numDigits="1"/);
  assert.match(String(start.body), /press 1/);
  await verifyCall.handler(twilioPost("/twilio/verify", { Digits: "1" }, `step=result&id=${id}`));
  await verifyCall.handler(twilioPost("/twilio/verify", { CallStatus: "completed" }, `step=status&id=${id}`));

  const call = await db.getCall(callId);
  assert.equal(call?.verification?.status, "verified", "status callback must not overwrite the result");
  assert.equal(call?.decision, "verified");
  assert.ok(sms.some((s) => s.to === GUARDIAN && /CONFIRMED/.test(s.body)));
});

test("entry point: forwarded public number maps to the family; trusted contacts are screened, not waved through", async () => {
  const fwd = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_fwd", From: "+6561119999", To: "+15559990000", ForwardedFrom: PUBLIC_OLD }));
  assert.match(String(fwd.body), /<ConversationRelay/);
  assert.match(String(fwd.body), /Mdm Tan&apos;s phone/);

  const trusted = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_dr", From: "+6560000001", To: SHIELD }));
  assert.match(String(trusted.body), /<ConversationRelay/, "no direct <Dial> for caller-ID matches");
  const call = await db.getCall(callIdOf(trusted.body));
  assert.equal(call?.trustedContact, "Dr Lee");
});

test("loop guard: never dial a number that routes back into Guardline", async () => {
  const m = (await db.getMember("demo-tan"))!;
  assert.equal(await routing.safeToDial(m, PUBLIC_OLD), false);
  assert.equal(await routing.safeToDial(m, SHIELD), false);
  assert.equal(await routing.safeToDial(m, "+6590000123"), true);
});

test("per-family dashboard tokens: one family's link can't open another's calls", async () => {
  await db.putMember({ ...baseMember, memberId: "other-family", shieldNumber: "+15005550099", forwardedNumbers: [], callerIds: [], guardians: [], dashboardTokenHash: sha256Hex("other-token") });
  assert.equal((await dashboard.handler(dashEvent("member=demo-tan", "other-token"))).statusCode, 401);
  assert.equal((await dashboard.handler(dashEvent("member=other-family", "other-token"))).statusCode, 200);
});

// ---------------- Production mode (DEMO_MODE off) ----------------
const { config } = await import("../src/lib/config.js");
const { finalizeCall } = await import("../src/lib/finalize.js");

async function inProductionMode(fn: () => Promise<void>) {
  config.demoMode = false;
  try {
    await fn();
  } finally {
    config.demoMode = true;
  }
}

test("production: connect without a ring-through number takes a message instead of faking a bridge", () =>
  inProductionMode(async () => {
    const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_prod_conn", From: "+6562229999", To: SHIELD }));
    const callId = callIdOf(res.body);
    const handoff = JSON.stringify({ action: "connect", callId });
    const act = await relayAction.handler(twilioPost("/twilio/relay-action", { CallSid: "CA_prod_conn", HandoffData: handoff }));
    assert.doesNotMatch(String(act.body), /Demo mode/);
    assert.match(String(act.body), /passed on your details/);
    assert.equal((await db.getCall(callId))?.outcome, "message");
  }));

test("production: '*' does not switch a caller into advisor mode", () =>
  inProductionMode(async () => {
    const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_prod_star", From: "+6563339999", To: SHIELD }));
    const callId = callIdOf(res.body);
    await connectWs("conn_prod_star", callId, "CA_prod_star");
    await wsMessage.handler(wsEvent("conn_prod_star", { type: "dtmf", digit: "*" }));
    assert.equal((await db.getCall(callId))?.mode, "screening");
  }));

test("production: a placeholder official number never yields a fake 'denied' or a community report", () =>
  inProductionMode(async () => {
    sms.length = 0;
    outboundCalls.length = 0;
    const from = "+6567770001";
    const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_prod_sim", From: from, To: SHIELD }));
    const callId = callIdOf(res.body);
    // A pending callback against a "sim:" organisation (e.g. data left over from a demo deploy).
    await db.updateCall(callId, {
      outcome: "verifying",
      claimedCategory: "bank",
      verification: { id: "v-prod-sim", orgSlug: "harbour-bank", orgName: "Harbour Bank", method: "callback", status: "pending", claim: "card issue", createdAt: Date.now() },
    });
    await finalizeCall(callId);
    const call = await db.getCall(callId);
    assert.equal(call?.verification?.status, "unresolved");
    assert.notEqual(call?.decision, "high_risk");
    assert.equal(outboundCalls.length, 0);
    assert.ok(!sms.some((s) => /did NOT call/.test(s.body)), "no fabricated denial");
    assert.ok(sms.some((s) => s.to === GUARDIAN && /Couldn't confirm/.test(s.body)));
    assert.equal(await db.getCommunityReports(from), 0);
  }));

// ---------------- PIN handling ----------------
test("keypad PIN: digits then # unlock call history; digits never reach the transcript", async () => {
  relayOut.length = 0;
  const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_pin", From: MEMBER_CALLS_FROM, To: SHIELD }));
  const callId = callIdOf(res.body);
  await connectWs("conn_pin", callId, "CA_pin");
  llmScript = [{ tools: [{ name: "get_recent_calls", input: {} }] }, { text: "Here are your recent calls." }];
  for (const digit of ["2", "4", "6", "8", "#"]) await wsMessage.handler(wsEvent("conn_pin", { type: "dtmf", digit }));
  const call = await db.getCall(callId);
  assert.equal(call?.pinVerified, true);
  const transcript = await db.getTranscript(callId);
  assert.ok(transcript.some((t) => t.text.includes("[PIN entered on keypad: correct]")));
  assert.ok(!transcript.some((t) => /2468/.test(t.text)));
  assert.equal([...table.values()].filter((i) => String(i.sk).startsWith("DTMF#")).length, 0, "keypad buffer cleared");
});

test("SMS family PIN: repeated wrong PINs lock commands and alert the family", async () => {
  sms.length = 0;
  const G = "+6590000777";
  await db.putMember({ ...baseMember, memberId: "lock-family", shieldNumber: "+15005550077", forwardedNumbers: [], callerIds: [], guardians: [{ name: "Ann", phone: G }] });
  const send = (body: string) => smsIncoming.handler(twilioPost("/twilio/sms", { From: G, To: "+15005550077", Body: body }));
  for (let i = 0; i < 4; i++) assert.match(String((await send("PAUSE 000000")).body), /isn&apos;t right/);
  assert.match(String((await send("PAUSE 000000")).body), /locked for 1 hour/);
  assert.match(String((await send(`PAUSE ${PIN}`)).body), /locked for 1 hour/, "even the right PIN is refused while locked");
  assert.equal((await db.getMember("lock-family"))?.protectionEnabled, true);
  assert.ok(sms.some((s) => s.to === G && /several wrong family PINs/.test(s.body)));
});

// ---------------- Dashboard token handling ----------------
test("dashboard: token only via Authorization header, never the query string", async () => {
  const viaQuery = await dashboard.handler(dashEvent("member=demo-tan&token=dash-token"));
  assert.equal(viaQuery.statusCode, 400);
  assert.doesNotMatch(String(viaQuery.body), /dash-token/, "token is never echoed back");

  const noAuth = await dashboard.handler(dashEvent("member=demo-tan"));
  assert.equal(noAuth.statusCode, 401);
  assert.equal((noAuth.headers as Record<string, string>)["WWW-Authenticate"], "Bearer");

  const ok = await dashboard.handler(dashEvent("member=demo-tan", "dash-token"));
  assert.equal(ok.statusCode, 200);
  assert.equal((ok.headers as Record<string, string>)["X-Content-Type-Options"], "nosniff");
});

test("dashboard page: query-string token links are refused; fragment token is moved out of the URL", async () => {
  const page = (q: string) =>
    dashboard.handler({ rawPath: "/dashboard", queryStringParameters: q ? Object.fromEntries(new URLSearchParams(q)) : undefined, headers: {} } as any);
  const bad = await page("token=dash-token");
  assert.equal(bad.statusCode, 400);
  assert.doesNotMatch(String(bad.body), /dash-token/);
  assert.match(String(bad.body), /#token=/);

  const good = await page("");
  assert.equal(good.statusCode, 200);
  const body = String(good.body);
  assert.match(body, /sessionStorage\.setItem/);
  assert.match(body, /history\.replaceState\(null,'',location\.pathname\)/);
  assert.doesNotMatch(body, /location\.search/, "the page never reads a token from the query string");
});

test("dashboard page: CSP pins the exact inline script and style, and forbids framing", async () => {
  const { createHash } = await import("node:crypto");
  const res = await dashboard.handler({ rawPath: "/dashboard", headers: {} } as any);
  const csp = (res.headers as Record<string, string>)["Content-Security-Policy"]!;
  const body = String(res.body);
  const script = /<script>([\s\S]*)<\/script>/.exec(body)![1]!;
  const style = /<style>([\s\S]*)<\/style>/.exec(body)![1]!;
  const h = (s: string) => createHash("sha256").update(s, "utf8").digest("base64");
  assert.ok(csp.includes(`script-src 'sha256-${h(script)}'`), "script hash matches the served script");
  assert.ok(csp.includes(`style-src 'sha256-${h(style)}'`), "style hash matches the served style");
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
});

// ---------------- Abuse / cost limits ----------------
const notify = await import("../src/lib/notify.js");

async function withLimits(overrides: Partial<typeof config.limits>, fn: () => Promise<void>) {
  const saved = { ...config.limits };
  Object.assign(config.limits, overrides);
  try {
    await fn();
  } finally {
    Object.assign(config.limits, saved);
  }
}

test("limits: a number calling too often is rejected unanswered; the family is told once", async () => {
  sms.length = 0;
  const caller = "+6569990001";
  const limit = config.limits.callsPerCallerHour;
  for (let i = 0; i < limit; i++) {
    const r = await voice.handler(twilioPost("/twilio/voice", { CallSid: `CA_rep${i}`, From: caller, To: SHIELD }));
    assert.match(String(r.body), /<ConversationRelay/);
  }
  const over1 = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_rep_x", From: caller, To: SHIELD }));
  const over2 = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_rep_y", From: caller, To: SHIELD }));
  assert.match(String(over1.body), /<Reject reason="busy"\/>/);
  assert.match(String(over2.body), /<Reject reason="busy"\/>/);
  assert.equal(sms.filter((s) => s.to === GUARDIAN && /more than \d+ times in an hour/.test(s.body)).length, 1);
  // The member's own phone is never rate limited.
  const member = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_rep_m", From: MEMBER_CALLS_FROM, To: SHIELD }));
  assert.match(String(member.body), /<ConversationRelay/);
});

test("limits: an unknown number texting the line gets one auto-reply a day", async () => {
  const stranger = "+6569990002";
  const first = await smsIncoming.handler(twilioPost("/twilio/sms", { From: stranger, To: SHIELD, Body: "hello?" }));
  const second = await smsIncoming.handler(twilioPost("/twilio/sms", { From: stranger, To: SHIELD, Body: "hello??" }));
  assert.match(String(first.body), /<Message>/);
  assert.doesNotMatch(String(second.body), /<Message>/);
});

test("limits: family texting budget sends one 'paused' notice, then drops", () =>
  withLimits({ smsPerFamilyHour: 2 }, async () => {
    sms.length = 0;
    const fam = { ...baseMember, memberId: "budget-family", guardians: [{ name: "Bo", phone: "+6590000888" }] };
    for (let i = 0; i < 5; i++) await notify.notifyGuardians(fam, `alert ${i}`);
    const got = sms.filter((s) => s.to === "+6590000888").map((s) => s.body);
    assert.equal(got.length, 3);
    assert.deepEqual(got.slice(0, 2), ["alert 0", "alert 1"]);
    assert.match(got[2]!, /texts are paused/);
  }));

test("limits: repeat alerts about the same caller are suppressed; withheld callers aren't merged", async () => {
  sms.length = 0;
  const fam = { ...baseMember, memberId: "dedupe-family", guardians: [{ name: "Cy", phone: "+6590000999" }] };
  await notify.alertGuardiansAboutCaller(fam, "+6569990003", "blocked #1");
  await notify.alertGuardiansAboutCaller(fam, "+6569990003", "blocked #2");
  await notify.alertGuardiansAboutCaller(fam, "anonymous", "withheld #1");
  await notify.alertGuardiansAboutCaller(fam, "anonymous", "withheld #2");
  assert.deepEqual(sms.filter((s) => s.to === "+6590000999").map((s) => s.body), ["blocked #1", "withheld #1", "withheld #2"]);
});

test("limits: verification calls are capped (here per organisation); the claim is reported unconfirmed", () =>
  withLimits({ verifyCallsPerOrgDay: 0 }, async () => {
    sms.length = 0;
    outboundCalls.length = 0;
    const res = await voice.handler(twilioPost("/twilio/voice", { CallSid: "CA_cap", From: "+6569990004", To: SHIELD }));
    const callId = callIdOf(res.body);
    await db.updateCall(callId, {
      outcome: "verifying",
      claimedCategory: "bank",
      verification: { id: "v-cap", orgSlug: "real-test-bank", orgName: "Real Test Bank", method: "callback", status: "pending", claim: "card", createdAt: Date.now() },
    });
    await finalizeCall(callId);
    assert.equal(outboundCalls.length, 0, "no outbound call once the cap is reached");
    const call = await db.getCall(callId);
    assert.equal(call?.verification?.status, "unresolved");
    assert.match(call?.verification?.detail ?? "", /limit/);
    assert.ok(sms.some((s) => s.to === GUARDIAN && /Couldn't confirm/.test(s.body)));
  }));

test("limits: RATE_LIMITS overrides are validated", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(
    process.execPath,
    ["--import", "tsx", "-e", "import('./src/lib/config.ts').then(m=>console.log(JSON.stringify(m.config.limits)))"],
    { env: { ...process.env, RATE_LIMITS: '{"callsPerCallerHour":10,"bogus":3,"smsPerFamilyHour":-1}' }, encoding: "utf8" },
  );
  const limits = JSON.parse(out.trim().split("\n").at(-1)!);
  assert.equal(limits.callsPerCallerHour, 10);
  assert.equal(limits.smsPerFamilyHour, 30, "negative values ignored");
  assert.equal(limits.bogus, undefined, "unknown keys ignored");
});
