import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { randomUUID } from "node:crypto";
import * as db from "../lib/db.js";
import { config, getSecrets } from "../lib/config.js";
import { forbidden, verifiedTwilioParams, xml } from "../lib/http.js";
import { isWithheld, normalizePhone, sameCountry } from "../lib/phone.js";
import { lookupLineType } from "../lib/twilio.js";
import * as twiml from "../lib/twiml.js";
import { advisorGreeting, screeningGreeting } from "../agent/prompts.js";
import { band, buildEvidence, decisionState, priorSignals } from "../agent/risk.js";
import { toCallRef } from "../lib/finalize.js";
import { alertGuardiansAboutCaller, guardianAlertText, notifyGuardians, repeatCallerText } from "../lib/notify.js";
import { hitLimit } from "../lib/rateLimit.js";
import { safeToDial } from "../lib/routing.js";
import type { CallMode, CallRecord, Member, Outcome } from "../types.js";

const HINTS = ["Singpass", "CPF", "DBS", "POSB", "OCBC", "UOB", "IRAS", "polyclinic", "Guardline", "reference"];

/**
 * POST /twilio/voice: entry point for every call (workflow M1).
 *
 * Protected configuration: the Guardline number IS the member's public number (ported in,
 * or the old public number forwards ALL calls here). The member's handset has a private
 * number that only Guardline dials, so the member can't accidentally answer an unscreened call.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const p = await verifiedTwilioParams(event);
  if (!p) return forbidden();

  const to = normalizePhone(p.To);
  // Forward-all setups: Twilio passes ForwardedFrom when the carrier provides it (not guaranteed),
  // so fall back to the dialled Guardline number.
  const forwardedFrom = p.ForwardedFrom ? normalizePhone(p.ForwardedFrom) : "";
  const member = (forwardedFrom && (await db.getMemberByLine(forwardedFrom, false))) || (await db.getMemberByLine(to));
  if (!member) {
    return xml(twiml.response(twiml.say("This number is not set up yet. Goodbye.") + twiml.hangup()));
  }
  const from = normalizePhone(p.From, member.country);
  const callSid = p.CallSid ?? "";
  const stirVerstat = p.StirVerstat || undefined;

  // S1: the member calling in gets the advisor. (Call history still needs their PIN,
  // because caller ID alone can be spoofed.)
  if (member.callerIds.includes(from)) {
    const callId = await createCall(member, from, to, callSid, "advisor", { stirVerstat });
    return xml(relayTwiml(callId, member, "advisor"));
  }

  // Repeat-call limit: every screened call costs relay minutes and AI tokens, and hammering the
  // line is itself a red flag. Rejecting unanswered costs nothing. The family hears about it once.
  const rate = await hitLimit("callsPerCallerHour", `${member.memberId}#${from}`);
  if (!rate.allowed) {
    if (rate.justExceeded) await notifyGuardians(member, repeatCallerText(member, from, rate.limit)).catch(() => {});
    return xml(twiml.response(twiml.reject()));
  }

  // Screening paused by a guardian (PAUSE + PIN): ring through, if that's safe.
  if (!member.protectionEnabled) return xml(await directDial(member));

  const contact = await db.getContact(member.memberId, from);
  if (contact?.list === "block") {
    await logQuickOutcome(member, from, to, callSid, "blocked_list", contact.label);
    return xml(twiml.response(twiml.say(`Sorry, ${member.firstName} isn't taking calls from this number. Goodbye.`) + twiml.hangup()));
  }

  // S3: community intelligence (distinct families, with expiry).
  const reports = isWithheld(from) ? 0 : await db.getCommunityReports(from);
  if (reports >= config.communityAutoReject) {
    const call = await logQuickOutcome(member, from, to, callSid, "auto_rejected", undefined, reports);
    await alertGuardiansAboutCaller(member, from, guardianAlertText(call, member)).catch(() => {});
    return xml(twiml.response(twiml.say("Sorry, this call can't be completed. Goodbye.") + twiml.hangup()));
  }

  let lineType: string | undefined;
  if (config.enableLookup && !isWithheld(from)) {
    const s = await getSecrets();
    lineType = await lookupLineType({ accountSid: s.twilioAccountSid, authToken: s.twilioAuthToken }, from);
  }
  // Trusted contacts are NOT waved through: caller ID can be spoofed. They get a short
  // identity check instead of full screening (the agent sees the match as a hint).
  const callId = await createCall(member, from, to, callSid, "screening", {
    reports,
    lineType,
    stirVerstat,
    trustedContact: contact?.list === "allow" ? contact.label || "trusted contact" : undefined,
  });
  return xml(relayTwiml(callId, member, "screening"));
}

async function createCall(
  member: Member,
  from: string,
  to: string,
  callSid: string,
  mode: CallMode,
  extra: { reports?: number; lineType?: string; stirVerstat?: string; trustedContact?: string } = {},
): Promise<string> {
  const prior =
    mode === "advisor"
      ? { score: 0, signals: [] as string[] }
      : priorSignals({
          withheld: isWithheld(from),
          foreign: !extra.trustedContact && !sameCountry(from, member.country),
          communityReports: extra.reports ?? 0,
          lineType: extra.lineType,
        });
  const t = { connect: config.thresholdConnect, high: config.thresholdHigh };
  const base: CallRecord = {
    callId: randomUUID(),
    callSid,
    memberId: member.memberId,
    from,
    to,
    mode,
    status: "active",
    outcome: "screening",
    createdAt: Date.now(),
    priorScore: prior.score,
    priorSignals: prior.signals,
    communityReports: extra.reports ?? 0,
    risk: { score: prior.score, band: band(prior.score, t), rulesScore: prior.score, llmScore: null, flags: prior.signals, critical: false },
    decision: "lower_risk_unverified",
    evidence: [],
    trustedContact: extra.trustedContact,
    stirVerstat: extra.stirVerstat,
    callerTurns: 0,
    language: mode === "advisor" ? member.language : config.language,
  };
  base.decision = decisionState(base, t);
  base.evidence = buildEvidence(base);
  await db.putCall(base);
  await db.putCallRef(member.memberId, toCallRef(base)); // shows up live on the dashboard
  return base.callId;
}

async function logQuickOutcome(
  member: Member,
  from: string,
  to: string,
  callSid: string,
  outcome: Outcome,
  label?: string,
  reports = 0,
): Promise<CallRecord> {
  const flags = reports ? [`Reported by ${reports} other Guardline families`] : [];
  const call: CallRecord = {
    callId: randomUUID(),
    callSid,
    memberId: member.memberId,
    from,
    to,
    mode: "screening",
    status: "ended",
    outcome,
    createdAt: Date.now(),
    priorScore: 0,
    priorSignals: flags,
    communityReports: reports,
    risk: { score: 100, band: "high", rulesScore: 0, llmScore: null, flags, critical: false },
    decision: "high_risk",
    evidence:
      outcome === "blocked_list"
        ? [{ kind: "against", text: `On the family's blocklist${label ? ` (${label})` : ""}`, source: "trusted_contact" }]
        : flags.map((text) => ({ kind: "against" as const, text, source: "community" as const })),
    claimedIdentity: label,
    callerTurns: 0,
    finalized: true,
  };
  await db.putCall(call);
  await db.putCallRef(member.memberId, toCallRef(call));
  return call;
}

function relayTwiml(callId: string, member: Member, mode: CallMode): string {
  return twiml.response(
    twiml.conversationRelay({
      wsUrl: config.wsUrl,
      actionUrl: `${config.httpBaseUrl}/twilio/relay-action`,
      welcomeGreeting: mode === "advisor" ? advisorGreeting(member) : screeningGreeting(member),
      language: mode === "advisor" ? member.language || config.language : config.language,
      ttsProvider: config.ttsProvider || undefined,
      voice: config.ttsVoice || undefined,
      hints: [...HINTS, member.firstName],
      turnDetection: config.turnDetection,
      extraLanguages: config.supportedLanguages,
      parameters: { callId },
    }),
  );
}

async function directDial(member: Member): Promise<string> {
  if (!member.phone && config.demoMode) {
    return twiml.response(twiml.say(`Screening is paused. Demo mode: this call would ring straight through to ${member.firstName}.`) + twiml.hangup());
  }
  if (!member.phone || !(await safeToDial(member, member.phone))) {
    return twiml.response(twiml.say(`Sorry, ${member.firstName} can't be reached right now. Goodbye.`) + twiml.hangup());
  }
  return twiml.response(twiml.dial({ number: member.phone, callerId: member.shieldNumber, timeout: 25 }));
}
