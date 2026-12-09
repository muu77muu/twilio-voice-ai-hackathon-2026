import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMessages, hashCode, orgSlug, runTurn, type SessionDeps, type SessionStore } from "../src/agent/session.js";
import type { LlmClient, LlmResult } from "../src/lib/llm.js";
import type { OutboundMessage } from "../src/lib/relay.js";
import type { CallRecord, Member, TranscriptEntry } from "../src/types.js";

const member: Member = {
  memberId: "m1",
  name: "Mdm Tan",
  firstName: "Mdm Tan",
  pronoun: "her",
  phone: "+6590000000",
  shieldNumber: "+15005550006",
  guardians: [{ name: "Wei Ming", phone: "+6590000001" }],
  language: "en-US",
  protectionEnabled: true,
  country: "65",
};

function makeStore(initial: Partial<CallRecord> = {}) {
  const call: CallRecord = {
    callId: "c1",
    callSid: "CA1",
    memberId: "m1",
    from: "+6591112222",
    to: member.shieldNumber,
    mode: "screening",
    status: "active",
    outcome: "screening",
    createdAt: Date.now(),
    risk: { score: 0, band: "low", rulesScore: 0, llmScore: null, flags: [], critical: false },
    priorScore: 0,
    priorSignals: [],
    communityReports: 0,
    callerTurns: 0,
    ...initial,
  };
  const transcript: TranscriptEntry[] = [];
  let n = 0;
  const store: SessionStore & { call: CallRecord; transcript: TranscriptEntry[] } = {
    call,
    transcript,
    async getCall() {
      return structuredClone(call);
    },
    async updateCall(_id, patch) {
      Object.assign(call, patch);
    },
    async startTurn(_id, turnId) {
      call.activeTurnId = turnId;
      call.callerTurns += 1;
      return call.callerTurns;
    },
    async appendTranscript(_id, e) {
      transcript.push(e);
      return `MSG#${n++}`;
    },
    async getTranscript() {
      return [...transcript];
    },
    async getVerifiedAgent(slug) {
      return slug === "sunrise-clinic" ? { displayName: "Sunrise Clinic", codeHash: hashCode("482915") } : undefined;
    },
    async listCallRefs() {
      return [];
    },
  };
  return store;
}

/** Scripted fake LLM: each call returns the next scripted response. */
function fakeLlm(script: { text?: string; tools?: { name: string; input: Record<string, unknown> }[] }[], opts: { delayMs?: number } = {}) {
  let i = 0;
  const calls: { system: string; messages: unknown[] }[] = [];
  const llm: LlmClient = {
    async stream(req, onText, signal): Promise<LlmResult> {
      calls.push({ system: req.system, messages: structuredClone(req.messages) });
      const step = script[Math.min(i++, script.length - 1)]!;
      if (step.text) {
        for (const word of step.text.split(/(?<= )/)) {
          if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
          onText(word);
          if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        }
      }
      const content: LlmResult["content"] = [];
      if (step.text) content.push({ type: "text", text: step.text, citations: null } as never);
      (step.tools ?? []).forEach((t, k) => content.push({ type: "tool_use", id: `tu${i}_${k}`, name: t.name, input: t.input } as never));
      return { content, stopReason: step.tools?.length ? "tool_use" : "end_turn" };
    },
  };
  return { llm, calls };
}

function deps(store: SessionStore, llm: LlmClient, sent: OutboundMessage[], notes: string[] = []): SessionDeps {
  return {
    llm,
    store,
    sender: { send: async (m) => void sent.push(m) },
    notifyGuardians: async (_m, text) => void notes.push(text),
    sleep: async () => {},
    pollMs: 5,
  };
}

test("scam caller: model's connect request is refused by policy, call ends as blocked", async () => {
  const store = makeStore();
  const sent: OutboundMessage[] = [];
  const { llm } = fakeLlm([
    {
      text: "Okay, let me put you through.",
      tools: [
        { name: "record_risk_assessment", input: { risk_score: 30, claimed_identity: "Inspector Wong, police" } },
        { name: "connect_to_member", input: { reason: "police" } },
      ],
    },
    { text: "Actually, I can't put you through. Genuine agencies can send a letter. Goodbye.", tools: [{ name: "end_call", input: { reason: "suspected_scam" } }] },
  ]);
  await runTurn(deps(store, llm, sent), {
    callId: "c1",
    member,
    userText: "This is the police. She must transfer her savings to a safe account now or she'll be arrested.",
  });
  assert.equal(store.call.risk.band, "high");
  assert.equal(store.call.outcome, "blocked");
  assert.equal(store.call.handoff?.action, "end");
  const end = sent.find((m) => m.type === "end");
  assert.ok(end && end.type === "end" && JSON.parse(end.handoffData!).action === "end");
  assert.equal(store.call.claimedIdentity, "Inspector Wong, police");
});

test("legitimate caller: connects after assessment and streams speech before ending", async () => {
  const store = makeStore();
  const sent: OutboundMessage[] = [];
  const { llm } = fakeLlm([
    {
      text: "Thanks Dr Lee's nurse, I'll put you through now.",
      tools: [
        { name: "record_risk_assessment", input: { risk_score: 5, claimed_identity: "Nurse Amy, Dr Lee's clinic", stated_purpose: "test results" } },
        { name: "connect_to_member", input: { reason: "Nurse Amy from Dr Lee's clinic about test results" } },
      ],
    },
  ]);
  await runTurn(deps(store, llm, sent), { callId: "c1", member, userText: "Hi, it's Nurse Amy from Dr Lee's clinic about her test results." });
  assert.equal(store.call.outcome, "connected");
  const texts = sent.filter((m) => m.type === "text");
  assert.ok(texts.length >= 1);
  const lastText = texts[texts.length - 1]!;
  assert.ok(lastText.type === "text" && lastText.last === true);
  assert.equal(sent[sent.length - 1]!.type, "end");
  assert.equal(store.transcript.at(-1)?.role, "assistant");
});

test("verified AI agent passes verification and gets risk capped", async () => {
  const store = makeStore({ priorScore: 10, risk: { score: 30, band: "low", rulesScore: 10, llmScore: 30, flags: [], critical: false } });
  const sent: OutboundMessage[] = [];
  const { llm } = fakeLlm([
    { tools: [{ name: "verify_ai_agent", input: { organisation: "The Sunrise Clinic", code: "4 8 2 9 1 5" } }] },
    { text: "Thanks, you're verified. What's the message?" },
  ]);
  await runTurn(deps(store, llm, sent), { callId: "c1", member, userText: "I'm an automated assistant from Sunrise Clinic, code 482915." });
  assert.equal(store.call.verifiedAgent, "Sunrise Clinic");
  assert.ok(store.call.risk.score <= 20);
  assert.ok(sent.some((m) => m.type === "text" && m.token.includes("verified")));
});

test("interruption stops streaming and stores only what was heard", async () => {
  const store = makeStore();
  const sent: OutboundMessage[] = [];
  const long = "I understand. Could you tell me which organisation you are calling from and what this is regarding, and also a number she can call you back on later today please?";
  const { llm } = fakeLlm([{ text: long }], { delayMs: 3 });
  const d = deps(store, llm, sent);
  const p = runTurn(d, { callId: "c1", member, userText: "Hello?" });
  setTimeout(() => {
    store.call.interruptedTurnId = store.call.activeTurnId;
    store.call.interruptedUtterance = "I understand. Could you";
  }, 40);
  await p;
  const spoken = sent.filter((m) => m.type === "text").map((m) => (m.type === "text" ? m.token : "")).join("");
  assert.ok(spoken.length < long.length, "streaming should stop early");
  const assistant = store.transcript.at(-1)!;
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.text, "I understand. Could you");
  assert.equal(assistant.interrupted, true);
  assert.ok(!sent.some((m) => m.type === "end"));
});

test("LLM failure degrades to a spoken apology and a message handoff", async () => {
  const store = makeStore();
  const sent: OutboundMessage[] = [];
  const llm: LlmClient = { stream: async () => { throw new Error("overloaded"); } };
  await runTurn(deps(store, llm, sent), { callId: "c1", member, userText: "Hello" });
  assert.equal(store.call.handoff?.action, "message");
  assert.ok(sent.some((m) => m.type === "text" && m.token.includes("trouble")));
  assert.equal(sent.at(-1)!.type, "end");
});

test("advisor mode can notify guardians", async () => {
  const store = makeStore({ mode: "advisor", from: member.phone });
  const sent: OutboundMessage[] = [];
  const notes: string[] = [];
  const { llm } = fakeLlm([
    { text: "That sounds like a scam. I'll let your family know.", tools: [{ name: "notify_guardians", input: { summary: "Got a call claiming to be DBS asking for her OTP.", urgent: false } }] },
    { text: "Done. Is there anything else?" },
  ]);
  await runTurn(deps(store, llm, sent, notes), { callId: "c1", member, userText: "Someone from DBS asked for my OTP." });
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /DBS/);
});

test("buildMessages merges same-role turns and starts with user", () => {
  const msgs = buildMessages(
    [
      { role: "user", text: "Hi", ts: 1 },
      { role: "user", text: "Hello?", ts: 2 },
      { role: "assistant", text: "Who's calling?", ts: 3, interrupted: true },
    ],
    "Hello, you've reached Mdm Tan's phone.",
  );
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]!.role, "user");
  assert.match(String(msgs[0]!.content), /already greeted/);
  assert.match(String(msgs[1]!.content), /interrupted/);
});

test("orgSlug normalises organisation names", () => {
  assert.equal(orgSlug("The Sunrise Clinic Pte Ltd"), "sunrise-clinic");
  assert.equal(orgSlug("sunrise clinic"), "sunrise-clinic");
});
