export type RiskBand = "low" | "medium" | "high";
export type CallMode = "screening" | "advisor";
export type Outcome =
  | "screening"
  | "connected"
  | "message"
  | "blocked"
  | "blocked_list"
  | "auto_rejected"
  | "allowlisted"
  | "advisor"
  | "abandoned"
  | "ended"
  | "failed";

export interface Member {
  memberId: string;
  name: string; // e.g. "Mdm Tan"
  firstName: string; // how the agent refers to them, e.g. "Mdm Tan"
  pronoun: "her" | "him" | "them";
  phone: string; // E.164 of the member's real phone
  shieldNumber: string; // E.164 of the Guardline Twilio number
  guardians: { name: string; phone: string }[];
  language: string; // preferred language for advisor mode, e.g. "en-US"
  protectionEnabled: boolean;
  country: string; // ISO calling code without +, e.g. "65"
}

export interface Contact {
  phone: string;
  list: "allow" | "block";
  label?: string;
}

export interface RiskState {
  score: number;
  band: RiskBand;
  rulesScore: number;
  llmScore: number | null;
  flags: string[];
  critical: boolean;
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
  priorSignals: string[];
  priorScore: number;
  communityReports: number;
  claimedIdentity?: string;
  purpose?: string;
  callbackNumber?: string;
  message?: string;
  summary?: string;
  callerIsAi?: boolean;
  verifiedAgent?: string;
  callerTurns: number;
  activeTurnId?: string;
  interruptedTurnId?: string;
  interruptedUtterance?: string;
  lastAssistantSk?: string;
  /** turnId whose assistant reply has been fully persisted. */
  completedTurnId?: string;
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
  score: number;
  band: RiskBand;
  claimedIdentity?: string;
  purpose?: string;
  message?: string;
  summary?: string;
  flags: string[];
  mode: CallMode;
  verifiedAgent?: string;
}
