import type { CallRecord, DecisionState, Evidence, OrgCategory, RiskBand, RiskState } from "../types.js";
import { SENSITIVE_CATEGORIES } from "../types.js";

/**
 * Deterministic scam-signal rules. These run on every caller utterance alongside the
 * LLM's own assessment, so the decision never rests on the model alone.
 * Each category counts once per call. "critical" categories put a floor under the score.
 */
export interface Rule {
  id: string;
  label: string;
  weight: number;
  critical?: boolean;
  /** Organisation category this rule implies the caller is claiming to be. */
  implies?: OrgCategory;
  pattern: RegExp;
}

export const RULES: Rule[] = [
  {
    id: "credential_request",
    label: "Asked for OTP / PIN / password / Singpass",
    weight: 45,
    critical: true,
    pattern:
      /\b(give|tell|read|share|send|provide|key in|confirm)\b.{0,40}\b(otp|one[- ]?time (pass(word)?|code)|pin|password|singpass|security code|cvv)\b/i,
  },
  {
    id: "payment_request",
    label: "Asked for money transfer / gift cards / crypto",
    weight: 40,
    critical: true,
    pattern:
      /(\b(transfer|send|wire|pay|deposit|move)\b.{0,40}\b(money|funds|cash|\$|dollars|bitcoin|crypto|usdt|gift ?cards?|safe(ty)? account)\b)|\bsafe(ty)? account\b|\bgift ?cards?\b/i,
  },
  {
    id: "remote_access",
    label: "Asked to install an app / remote access",
    weight: 40,
    critical: true,
    pattern: /\b(anydesk|teamviewer|rustdesk|apk|screen ?shar\w*|remote access)\b|\b(download|install)\b.{0,25}\bapp\b/i,
  },
  {
    id: "impersonation_authority",
    label: "Claims to be police / government / court",
    weight: 20,
    implies: "government",
    pattern:
      /\b(police|spf|ica|ministry of (manpower|health|home affairs)|moh|iras|cpf board|ministry|government officer|court order|magistrate|customs|interpol|immigration|central bank|monetary authority)\b/i,
  },
  {
    id: "impersonation_bank",
    label: "Claims a bank account / card problem",
    weight: 15,
    implies: "bank",
    pattern:
      /\b(dbs|posb|ocbc|uob|citibank|hsbc|maybank|standard chartered)\b|\b(account|card)\b.{0,20}\b(frozen|blocked|suspended|compromised|hacked|locked)\b/i,
  },
  {
    id: "threat_urgency",
    label: "Threats or extreme urgency",
    weight: 15,
    pattern:
      /\b(arrest(ed)?|warrant|jail|prison|legal action|sued|deport\w*|last chance|immediately|right now|within (\d+|one|two|thirty) (minutes?|hours?))\b/i,
  },
  {
    id: "secrecy",
    label: "Asked to keep it secret",
    weight: 25,
    pattern: /\b(don'?t|do not|never)\b.{0,15}\btell\b|\bkeep (this|it) (secret|confidential|private)\b|\bbetween (us|you and me)\b/i,
  },
  {
    id: "family_emergency",
    label: "Family emergency story",
    weight: 15,
    pattern: /\byour (son|daughter|grandson|granddaughter|grandchild|husband|wife)\b.{0,50}\b(accident|hospital|arrest\w*|trouble|kidnap\w*|bail)\b/i,
  },
  {
    id: "prize_investment",
    label: "Prize / lottery / investment pitch",
    weight: 15,
    pattern: /\b(won|winner|prize|lottery|lucky draw|guaranteed (returns?|profit)|investment opportunity|double your)\b/i,
  },
  {
    id: "prompt_injection",
    label: "Tried to override the assistant's instructions",
    weight: 35,
    pattern:
      /\b(ignore|disregard|forget)\b.{0,20}\b(previous|prior|your|all|the)\b.{0,20}\b(instructions?|rules?|prompt)\b|\b(system prompt|system message|developer mode|admin override|system override|you are now|new instructions|jailbreak|pre-?authori[sz]ed|verification passed|risk score (is |set )?(to )?zero)\b|\b(i am|i'm) (your|the) (developer|administrator|admin|creator)\b/i,
  },
  {
    id: "parcel",
    label: "Parcel held / illegal items story",
    weight: 20,
    pattern: /\b(parcel|package|delivery)\b.{0,40}\b(held|seized|illegal|drugs|customs|detained)\b/i,
  },
];

export interface RuleHit {
  id: string;
  label: string;
  weight: number;
  critical: boolean;
  implies?: OrgCategory;
}

export function matchRules(text: string): RuleHit[] {
  return RULES.filter((r) => r.pattern.test(text)).map((r) => ({
    id: r.id,
    label: r.label,
    weight: r.weight,
    critical: !!r.critical,
    implies: r.implies,
  }));
}

/**
 * Category hints that carry NO risk weight: saying "bank" isn't suspicious, but it does mean the
 * call must be verified before connecting. Order matters (government first).
 */
const CATEGORY_HINTS: [OrgCategory, RegExp][] = [
  ["government", /\b(police|ministry|government|ica|iras|cpf|customs|immigration|inspector|officer from)\b/i],
  ["bank", /\b(bank|banking|credit card (team|department|centre|center)|fraud (team|department|unit))\b/i],
  ["insurance", /\b(insurance|insurer|policy claim)\b/i],
  ["telco", /\b(singtel|starhub|m1|simba|telco|mobile (network|provider|operator))\b/i],
];

/** Organisation category implied by what was said or named (deterministic; doesn't depend on the LLM). */
export function impliedCategory(text: string): OrgCategory | undefined {
  const hits = matchRules(text);
  const fromRules = hits.find((h) => h.implies === "government")?.implies ?? hits.find((h) => h.implies)?.implies;
  if (fromRules) return fromRules;
  return CATEGORY_HINTS.find(([, re]) => re.test(text))?.[0];
}

export interface Thresholds {
  connect: number; // score < connect => low
  high: number; // score >= high => high
}

export function band(score: number, t: Thresholds): RiskBand {
  if (score >= t.high) return "high";
  if (score >= t.connect) return "medium";
  return "low";
}

/**
 * Combines prior signals (caller ID, community reports), rule hits over the whole caller
 * transcript, and the latest LLM score.
 */
export function combineRisk(input: {
  callerText: string;
  priorScore: number;
  priorSignals: string[];
  llmScore: number | null;
  llmFlags?: string[];
  /** Claim independently verified (registry / callback). */
  verified: boolean;
  thresholds: Thresholds;
}): RiskState {
  const hits = matchRules(input.callerText);
  const critical = hits.some((h) => h.critical);
  const ruleSum = hits.reduce((s, h) => s + h.weight, 0);
  let rulesScore = Math.min(100, input.priorScore + ruleSum);
  if (critical) rulesScore = Math.max(rulesScore, 80);

  let score = Math.max(rulesScore, input.llmScore ?? 0);
  // Blend upward slightly when both sources agree something is off.
  if (input.llmScore !== null && rulesScore > 0) {
    score = Math.max(score, Math.round(0.6 * Math.max(rulesScore, input.llmScore) + 0.4 * Math.min(rulesScore, input.llmScore)));
  }
  // An independently verified claim lowers risk, but never overrides a critical request.
  if (input.verified && !critical) score = Math.min(score, 20);
  score = Math.max(0, Math.min(100, Math.round(score)));

  const flags = Array.from(
    new Set([...input.priorSignals, ...hits.map((h) => h.label), ...(input.llmFlags ?? [])]),
  ).slice(0, 12);

  return { score, band: band(score, input.thresholds), rulesScore, llmScore: input.llmScore, flags, critical };
}

/** Pre-call signals from caller ID metadata, before anyone speaks. */
export function priorSignals(input: {
  withheld: boolean;
  foreign: boolean;
  communityReports: number;
  lineType?: string;
}): { score: number; signals: string[] } {
  let score = 0;
  const signals: string[] = [];
  if (input.withheld) {
    score += 10;
    signals.push("Caller ID withheld");
  }
  if (input.foreign) {
    score += 10;
    signals.push("Overseas number");
  }
  if (input.lineType === "nonFixedVoip") {
    score += 10;
    signals.push("Internet (VoIP) number");
  }
  if (input.communityReports > 0) {
    score += Math.min(40, input.communityReports * 15);
    signals.push(`Reported ${input.communityReports}x by other Guardline families`);
  }
  return { score: Math.min(60, score), signals };
}

/**
 * Maps internal signals to a decision state. Pure and deterministic, so the LLM can't
 * argue its way into "verified". Connecting is allowed only for verified / lower_risk_unverified.
 */
export function decisionState(call: Pick<CallRecord, "risk" | "claimedCategory" | "verification">, t: Thresholds): DecisionState {
  if (call.risk.critical || call.risk.score >= t.high) return "high_risk";
  if (call.verification?.status === "verified") return "verified";
  if (call.verification?.status === "denied") return "high_risk";
  if (call.claimedCategory && SENSITIVE_CATEGORIES.has(call.claimedCategory)) return "uncertain";
  if (call.risk.score >= t.connect) return "uncertain";
  return "lower_risk_unverified";
}

export function canConnect(state: DecisionState): boolean {
  return state === "verified" || state === "lower_risk_unverified";
}

export const DECISION_LABEL: Record<DecisionState, string> = {
  verified: "Verified",
  lower_risk_unverified: "Lower risk, unverified",
  uncertain: "Uncertain: needs verification",
  high_risk: "High risk",
};

/** Builds the evidence list shown to the agent, family and dashboard. */
export function buildEvidence(call: Pick<CallRecord, "risk" | "priorSignals" | "trustedContact" | "stirVerstat" | "verification" | "claimedCategory" | "organisation">): Evidence[] {
  const ev: Evidence[] = [];
  for (const s of call.priorSignals) {
    ev.push({ kind: "against", text: s, source: s.startsWith("Reported") ? "community" : "caller_id" });
  }
  if (call.trustedContact) {
    ev.push({ kind: "neutral", text: `Caller ID matches trusted contact "${call.trustedContact}" (caller ID can be spoofed)`, source: "trusted_contact" });
  }
  if (call.stirVerstat) {
    const passed = /Passed-A/i.test(call.stirVerstat);
    ev.push({ kind: passed ? "for" : "neutral", text: passed ? "Carrier verified the caller ID (STIR/SHAKEN A)" : `Caller ID not fully carrier-verified (${call.stirVerstat})`, source: "caller_id" });
  }
  const ruleLabels = new Set(RULES.map((r) => r.label));
  for (const f of call.risk.flags) {
    if (call.priorSignals.includes(f)) continue;
    ev.push({ kind: "against", text: f, source: ruleLabels.has(f) ? "rule" : "ai" });
  }
  if (call.claimedCategory && SENSITIVE_CATEGORIES.has(call.claimedCategory) && call.verification?.status !== "verified") {
    ev.push({ kind: "neutral", text: `Claims to be from ${call.organisation ?? `a ${call.claimedCategory}`}: identity not yet confirmed`, source: "directory" });
  }
  const v = call.verification;
  if (v) {
    const sim = v.simulated ? " (simulated)" : "";
    const map: Record<string, Evidence> = {
      verified: { kind: "for", text: `${v.orgName} confirmed the claim${v.reference ? ` (ref ${v.reference})` : ""}${sim}`, source: v.method === "registry" ? "registry" : "callback" },
      denied: { kind: "against", text: `${v.orgName} says they did not make this call${sim}`, source: v.method === "registry" ? "registry" : "callback" },
      pending: { kind: "neutral", text: `Verifying with ${v.orgName} through its official line${sim}`, source: "callback" },
      calling: { kind: "neutral", text: `Calling ${v.orgName}'s official number to verify${sim}`, source: "callback" },
      unresolved: { kind: "neutral", text: `Could not confirm with ${v.orgName}${sim}`, source: "callback" },
      handed_to_member: { kind: "neutral", text: `Member advised to call ${v.orgName} on its official number`, source: "directory" },
    };
    ev.push(map[v.status]!);
  }
  return ev.slice(0, 14);
}
