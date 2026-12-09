import type { RiskBand, RiskState } from "../types.js";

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
    pattern:
      /\b(police|spf|ica|ministry of (manpower|health|home affairs)|moh|iras|cpf board|ministry|government officer|court order|magistrate|customs|interpol|immigration|central bank|monetary authority)\b/i,
  },
  {
    id: "impersonation_bank",
    label: "Claims a bank account / card problem",
    weight: 15,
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
}

export function matchRules(text: string): RuleHit[] {
  return RULES.filter((r) => r.pattern.test(text)).map((r) => ({
    id: r.id,
    label: r.label,
    weight: r.weight,
    critical: !!r.critical,
  }));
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
  verifiedAgent: boolean;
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
  // A cryptographically/registry-verified AI agent is trusted unless it does something critical.
  if (input.verifiedAgent && !critical) score = Math.min(score, 20);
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
