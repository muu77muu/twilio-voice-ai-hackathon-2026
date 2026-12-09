export type RiskBand = "low" | "medium" | "high";
export type CallMode = "screening" | "advisor";

/**
 * What the system is willing to say about a caller. Deliberately not a probability:
 * Guardline never certifies a caller as "safe".
 */
export type DecisionState = "verified" | "lower_risk_unverified" | "uncertain" | "high_risk";

/** Claims about these kinds of organisation can only be connected once independently verified. */
export type OrgCategory = "bank" | "government" | "insurance" | "telco" | "healthcare" | "delivery" | "personal" | "other";
export const SENSITIVE_CATEGORIES: ReadonlySet<OrgCategory> = new Set(["bank", "government", "insurance", "telco"]);

export type Outcome =
  | "screening"
  | "connected"
  | "message"
  | "verifying"
  | "blocked"
  | "blocked_list"
  | "auto_rejected"
  | "advisor"
  | "abandoned"
  | "ended"
  | "failed";

export interface Member {
  memberId: string;
  name: string; // e.g. "Mdm Tan Siew Lan"
  firstName: string; // how the agent refers to them, e.g. "Mdm Tan"
  pronoun: "her" | "him" | "them";
  /**
   * PRIVATE ring-through number: the handset line only Guardline dials. Never published.
   * Empty in demo mode (connect is simulated).
   */
  phone: string;
  /** Numbers the member calls FROM (private + public SIM), used to recognise them for advisor mode. */
  callerIds: string[];
  /** The Guardline Twilio number (the member's public number in a ported / forward-all setup). */
  shieldNumber: string;
  /** Existing public numbers forwarded to Guardline (matched via Twilio's ForwardedFrom when carriers send it). */
  forwardedNumbers: string[];
  guardians: { name: string; phone: string }[];
  language: string;
  protectionEnabled: boolean;
  country: string; // calling code without +, e.g. "65"
  /** sha256 of the family's dashboard token (per family, not global). */
  dashboardTokenHash?: string;
  /** sha256 of the guardian PIN required for privileged SMS commands. */
  guardianPinHash?: string;
  /** sha256 of the member's PIN, required before advisor mode reads out call history. */
  memberPinHash?: string;
}

export interface Contact {
  phone: string;
  list: "allow" | "block";
  label?: string;
}

export interface RiskState {
  /** Internal score used for thresholds. Never shown to users as a percentage. */
  score: number;
  band: RiskBand;
  rulesScore: number;
  llmScore: number | null;
  flags: string[];
  critical: boolean;
}

export interface Evidence {
  kind: "for" | "against" | "neutral";
  text: string;
  source: "caller_id" | "rule" | "ai" | "community" | "directory" | "registry" | "callback" | "trusted_contact";
}

/** Directory of organisations with independently sourced official numbers. */
export interface Organisation {
  slug: string;
  name: string;
  aliases: string[];
  category: OrgCategory;
  /** Official number from an independent source (or "sim:<id>" for the demo's simulated desk). */
  officialNumber: string;
  /** Spoken/texted form of how to reach them officially. */
  officialContactText: string;
  /** registry = org exposes a case-reference check (simulated in the demo). */
  registry: boolean;
  /** callback = Guardline phones the official number; member_callback = member is told to call it themselves. */
  verification: "callback" | "member_callback" | "none";
  notes?: string;
  /** Fictional demo organisation (its case registry is synthetic). */
  simulated?: boolean;
}

export type VerificationStatus = "pending" | "calling" | "verified" | "denied" | "unresolved" | "handed_to_member";

export interface Verification {
  id: string;
  orgSlug: string;
  orgName: string;
  method: "registry" | "callback" | "member_callback";
  status: VerificationStatus;
  reference?: string;
  claim: string;
  callerName?: string;
  simulated?: boolean;
  createdAt: number;
  resolvedAt?: number;
  detail?: string;
}

export interface CallRecord {
  callId: string;
  callSid: string;
  memberId: string;
  from: string;
  to: string;
  mode: CallMode;
  status: "active" | "ended";
  outcome: Outcome;
  createdAt: number;
  risk: RiskState;
  decision: DecisionState;
  evidence: Evidence[];
  priorScore: number;
  priorSignals: string[];
  communityReports: number;
  /** Caller ID matched an allowlisted contact. Treated as a hint only: caller ID can be spoofed. */
  trustedContact?: string;
  /** Carrier STIR/SHAKEN result when Twilio provides it (US carriers). */
  stirVerstat?: string;
  /** Category of organisation the caller claims to represent (directory or rule-derived). */
  claimedCategory?: OrgCategory;
  organisation?: string;
  reference?: string;
  verification?: Verification;
  claimedIdentity?: string;
  purpose?: string;
  callbackNumber?: string;
  message?: string;
  summary?: string;
  callerTurns: number;
  activeTurnId?: string;
  interruptedTurnId?: string;
  interruptedUtterance?: string;
  lastAssistantSk?: string;
  /** turnId whose assistant reply has been fully persisted. */
  completedTurnId?: string;
  /** Advisor mode: member confirmed their PIN this call (checked by code, never by the model). */
  pinVerified?: boolean;
  /** Advisor mode: the agent asked for the PIN, so the next 4-8 digit run is treated as an attempt. */
  awaitingPin?: boolean;
  /** Advisor mode: notify_guardians texts sent this call (capped). */
  guardianNotifies?: number;
  language?: string;
  finalized?: boolean;
  handoff?: Handoff;
}

export interface Handoff {
  action: "connect" | "message" | "end";
  callId: string;
  reason?: string;
}

export interface TranscriptEntry {
  role: "user" | "assistant";
  text: string;
  ts: number;
  interrupted?: boolean;
}

export interface CallRef {
  callId: string;
  createdAt: number;
  from: string;
  outcome: Outcome;
  decision: DecisionState;
  claimedIdentity?: string;
  purpose?: string;
  message?: string;
  summary?: string;
  evidence: Evidence[];
  mode: CallMode;
  organisation?: string;
  verification?: Pick<Verification, "status" | "orgName" | "method" | "simulated" | "detail" | "reference">;
}

/** member = advisor-mode PIN (voice), guardian = family PIN (SMS commands). */
export type PinKind = "member" | "guardian";

/** Wrong-PIN rate limiting, per family and PIN kind. */
export interface PinGuardState {
  fails: number;
  windowStart: number;
  lockedUntil?: number;
}
