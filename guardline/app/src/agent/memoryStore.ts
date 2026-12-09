import type { CallRecord, CallRef, Member, Organisation, PinGuardState, TranscriptEntry } from "../types.js";
import type { SessionStore } from "./session.js";

/**
 * In-memory SessionStore for tests and the offline evaluation harness.
 * Mirrors the DynamoDB-backed store's behaviour closely enough for the agent turn runner.
 */
export interface MemoryStore extends SessionStore {
  call: CallRecord;
  transcript: TranscriptEntry[];
  pinGuards: Map<string, PinGuardState>;
}

export function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(the|pte|ltd|limited|inc|bhd|singapore)\b/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const DEMO_ORGS: Organisation[] = [
  {
    slug: "harbour-bank",
    name: "Harbour Bank",
    aliases: ["Harbour Bank fraud team", "Harbour"],
    category: "bank",
    officialNumber: "sim:harbour-bank",
    officialContactText: "the Harbour Bank hotline printed on the back of her card",
    registry: true,
    verification: "callback",
    simulated: true,
  },
  {
    slug: "sunrise-clinic",
    name: "Sunrise Clinic",
    aliases: ["Sunrise Medical Clinic"],
    category: "healthcare",
    officialNumber: "sim:sunrise-clinic",
    officialContactText: "the clinic's number on her appointment card",
    registry: true,
    verification: "member_callback",
    simulated: true,
  },
  {
    slug: "kopi-express",
    name: "Kopi Express",
    aliases: ["Kopi Express Delivery"],
    category: "delivery",
    officialNumber: "sim:kopi-express",
    officialContactText: "the Kopi Express app",
    registry: false,
    verification: "none",
    simulated: true,
  },
];

export const DEMO_CASES: { org: string; ref: string; purpose: string }[] = [
  { org: "harbour-bank", ref: "HB4471", purpose: "replacement debit card ready for collection" },
  { org: "sunrise-clinic", ref: "SC2210", purpose: "flu vaccination appointment on Friday" },
];

export function demoMember(overrides: Partial<Member> = {}): Member {
  return {
    memberId: "m1",
    name: "Mdm Tan Siew Lan",
    firstName: "Mdm Tan",
    pronoun: "her",
    phone: "+6590000000",
    callerIds: ["+6590000000"],
    shieldNumber: "+15005550006",
    forwardedNumbers: [],
    guardians: [{ name: "Wei Ming", phone: "+6590000001" }],
    language: "en-US",
    protectionEnabled: true,
    country: "65",
    ...overrides,
  };
}

export function newCall(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    callId: "c1",
    callSid: "CA1",
    memberId: "m1",
    from: "+6591112222",
    to: "+15005550006",
    mode: "screening",
    status: "active",
    outcome: "screening",
    createdAt: Date.now(),
    risk: { score: 0, band: "low", rulesScore: 0, llmScore: null, flags: [], critical: false },
    decision: "lower_risk_unverified",
    evidence: [],
    priorScore: 0,
    priorSignals: [],
    communityReports: 0,
    callerTurns: 0,
    ...overrides,
  };
}

export function memoryStore(callOverrides: Partial<CallRecord> = {}, memberId = "m1"): MemoryStore {
  const call = newCall({ memberId, ...callOverrides });
  const transcript: TranscriptEntry[] = [];
  const refs: CallRef[] = [];
  const pinGuards = new Map<string, PinGuardState>();
  let n = 0;
  return {
    call,
    transcript,
    pinGuards,
    async getPinGuard(memberId, kind) {
      const g = pinGuards.get(`${memberId}#${kind}`);
      return g && { ...g };
    },
    async putPinGuard(memberId, kind, state) {
      pinGuards.set(`${memberId}#${kind}`, { ...state });
    },
    async getCall() {
      return structuredClone(call);
    },
    async updateCall(_id, patch) {
      Object.assign(call, structuredClone(patch));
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
    async listCallRefs() {
      return refs;
    },
    async findOrganisation(name) {
      const s = slug(name);
      return DEMO_ORGS.find((o) => o.slug === s || o.aliases.some((a) => slug(a) === s));
    },
    async getCaseRecord(orgSlug, reference) {
      const ref = reference.toUpperCase().replace(/[^A-Z0-9]/g, "");
      const c = DEMO_CASES.find((x) => x.org === orgSlug && x.ref === ref);
      return c ? { memberId, purpose: c.purpose } : undefined;
    },
  };
}
