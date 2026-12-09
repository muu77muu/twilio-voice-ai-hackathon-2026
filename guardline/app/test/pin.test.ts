import { test } from "node:test";
import assert from "node:assert/strict";
import { PIN_MAX_FAILS, attemptPin, digitRuns, processSpokenPin } from "../src/agent/pin.js";
import { runTurn } from "../src/agent/session.js";
import { demoMember, memoryStore } from "../src/agent/memoryStore.js";
import { sha256Hex } from "../src/lib/hash.js";
import type { LlmClient, LlmRequest } from "../src/lib/llm.js";

const HASH = sha256Hex("2468");

test("digitRuns reads written, spaced and spoken digits", () => {
  assert.deepEqual(digitRuns("my pin is 2468").map((r) => r.digits), ["2468"]);
  assert.deepEqual(digitRuns("it's 24 68").map((r) => r.digits), ["2468"]);
  assert.deepEqual(digitRuns("Two, four, six, eight.").map((r) => r.digits), ["2468"]);
  assert.deepEqual(digitRuns("double four six eight").map((r) => r.digits), ["4468"]);
  assert.deepEqual(digitRuns("one bank called, then 9123 4567 called").map((r) => r.digits), ["1", "91234567"]);
});

test("spoken PIN is verified by code and redacted", async () => {
  const store = memoryStore();
  const r = await processSpokenPin(store, "m1", "Okay, my PIN is two four six eight.", HASH, false);
  assert.equal(r.attempt?.result, "ok");
  assert.equal(r.text, "Okay, my PIN is [PIN entered: correct].");
});

test("a wrong spoken PIN is redacted too; unrelated numbers are left alone", async () => {
  const store = memoryStore();
  const wrong = await processSpokenPin(store, "m1", "my pin is 1357", HASH, false);
  assert.equal(wrong.attempt?.result, "wrong");
  assert.doesNotMatch(wrong.text, /1357/);
  const other = await processSpokenPin(store, "m1", "a number 9123 4567 called me about my bank", HASH, false);
  assert.equal(other.attempt, undefined);
  assert.match(other.text, /9123 4567/);
  const asked = await processSpokenPin(store, "m1", "it's 1 3 5 7", HASH, true);
  assert.equal(asked.attempt?.result, "wrong", "after the agent asks for the PIN, a digit run counts as an attempt");
});

test("wrong PINs lock entry after the limit, even for the right PIN, and are counted per kind", async () => {
  const store = memoryStore();
  const now = 1_000_000;
  for (let i = 1; i < PIN_MAX_FAILS; i++) {
    assert.deepEqual(await attemptPin(store, "m1", "member", ["0000"], HASH, now + i), { result: "wrong", justLocked: false });
  }
  assert.deepEqual(await attemptPin(store, "m1", "member", ["0000"], HASH, now + 10), { result: "wrong", justLocked: true });
  assert.deepEqual(await attemptPin(store, "m1", "member", ["2468"], HASH, now + 20), { result: "locked" });
  assert.equal((await attemptPin(store, "m1", "guardian", ["2468"], HASH, now + 20)).result, "ok", "separate counter");
  assert.equal((await attemptPin(store, "m1", "member", ["2468"], HASH, now + 2 * 60 * 60 * 1000)).result, "ok", "lock expires");
});

test("advisor turn: the PIN never reaches the model or the transcript; history is then available", async () => {
  const store = memoryStore({ mode: "advisor" });
  const seen: LlmRequest[] = [];
  let step = 0;
  const llm: LlmClient = {
    async stream(req, onText) {
      seen.push(structuredClone(req));
      if (step++ === 0) return { content: [{ type: "tool_use", id: "t1", name: "get_recent_calls", input: {} } as never], stopReason: "tool_use" };
      onText("Here are your recent calls.");
      return { content: [{ type: "text", text: "Here are your recent calls.", citations: null } as never], stopReason: "end_turn" };
    },
  };
  const notes: string[] = [];
  await runTurn(
    { llm, store, sender: { send: async () => {} }, notifyGuardians: async (_m, t) => void notes.push(t), sleep: async () => {}, pollMs: 5 },
    { callId: "c1", member: demoMember({ memberPinHash: HASH }), userText: "Who called me today? My PIN is 2 4 6 8." },
  );
  assert.equal(store.call.pinVerified, true);
  assert.ok(!JSON.stringify(seen).includes("2 4 6 8") && !JSON.stringify(seen).match(/2\s*4\s*6\s*8/), "model never sees the PIN");
  assert.ok(!store.transcript.some((t) => /2\s*4\s*6\s*8/.test(t.text)), "transcript never stores the PIN");
  assert.ok(store.transcript.some((t) => t.text.includes("[PIN entered: correct]")));
  const toolResult = JSON.stringify(seen[1]!.messages.at(-1));
  assert.doesNotMatch(toolResult, /PIN not confirmed/);
});

test("advisor turn: lockout alerts the family", async () => {
  const store = memoryStore({ mode: "advisor" });
  const notes: string[] = [];
  const llm: LlmClient = { async stream() { return { content: [], stopReason: "end_turn" }; } };
  const member = demoMember({ memberPinHash: HASH });
  for (let i = 0; i < PIN_MAX_FAILS; i++) {
    await runTurn(
      { llm, store, sender: { send: async () => {} }, notifyGuardians: async (_m, t) => void notes.push(t), sleep: async () => {}, pollMs: 5 },
      { callId: "c1", member, userText: `my pin is 11${i}1` },
    );
  }
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /locked for 1 hour/);
  assert.notEqual(store.call.pinVerified, true);
  assert.ok(store.transcript.at(-1)!.text.includes("locked"));
});
