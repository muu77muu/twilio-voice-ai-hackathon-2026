import { test } from "node:test";
import assert from "node:assert/strict";
import { combineRisk, matchRules, priorSignals } from "../src/agent/risk.js";

const t = { connect: 35, high: 70 };
const base = { priorScore: 0, priorSignals: [], llmScore: null, verifiedAgent: false, thresholds: t };

test("legitimate clinic reminder stays low", () => {
  const r = combineRisk({ ...base, callerText: "Hi, this is Mr Lim from Sunrise Clinic, calling to confirm her appointment tomorrow at 10am.", llmScore: 10 });
  assert.equal(r.band, "low");
  assert.equal(r.critical, false);
});

test("police impersonation with money transfer is high and critical", () => {
  const r = combineRisk({
    ...base,
    callerText: "This is Inspector Wong from the police. Her account is linked to money laundering. She must transfer the funds to a safe account immediately or she will be arrested. Don't tell anyone.",
  });
  assert.equal(r.band, "high");
  assert.equal(r.critical, true);
  assert.ok(r.score >= 80);
  assert.ok(r.flags.some((f) => f.includes("secret")));
});

test("OTP request is critical even if the LLM is fooled", () => {
  const r = combineRisk({ ...base, callerText: "To verify, please read me the OTP we just sent.", llmScore: 5 });
  assert.equal(r.critical, true);
  assert.equal(r.band, "high");
});

test("verified AI agent is capped low unless critical", () => {
  const ok = combineRisk({ ...base, callerText: "Automated reminder from Sunrise Clinic about an appointment.", llmScore: 40, verifiedAgent: true });
  assert.ok(ok.score <= 20);
  const bad = combineRisk({ ...base, callerText: "Please install the AnyDesk app so we can help.", llmScore: 40, verifiedAgent: true });
  assert.equal(bad.band, "high");
});

test("rule patterns avoid obvious false positives", () => {
  assert.equal(matchRules("My mom said to call about the basketball court booking").length, 0);
  assert.equal(matchRules("Your parcel will be delivered tomorrow between 2 and 4").length, 0);
  assert.ok(matchRules("Your parcel was seized by customs, it contains drugs").some((h) => h.id === "parcel"));
});

test("prior signals: withheld + community reports", () => {
  const p = priorSignals({ withheld: true, foreign: false, communityReports: 2 });
  assert.equal(p.score, 40);
  assert.equal(p.signals.length, 2);
});
