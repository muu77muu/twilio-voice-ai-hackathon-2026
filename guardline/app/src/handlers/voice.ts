import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { randomUUID } from "node:crypto";
import * as db from "../lib/db.js";
import { config, getSecrets } from "../lib/config.js";
import { forbidden, verifiedTwilioParams, xml } from "../lib/http.js";
import { isWithheld, normalizePhone, sameCountry } from "../lib/phone.js";
import { lookupLineType } from "../lib/twilio.js";
import * as twiml from "../lib/twiml.js";
import { advisorGreeting, screeningGreeting } from "../agent/prompts.js";
import { band, priorSignals } from "../agent/risk.js";
import { toCallRef } from "../lib/finalize.js";
import { guardianAlertText, notifyGuardians } from "../lib/notify.js";
import type { CallMode, CallRecord, Member, Outcome } from "../types.js";

const HINTS = ["Singpass", "CPF", "DBS", "POSB", "OCBC", "UOB", "IRAS", "polyclinic", "Guardline"];

/** POST /twilio/voice — entry point for every call to a Guardline number (workflow M1). */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const p = await verifiedTwilioParams(event);
  if (!p) return forbidden();

  const to = normalizePhone(p.To);
  const member = await db.getMemberByLine(to);
  if (!member) {
    return xml(twiml.response(twiml.say("This number is not set up yet. Goodbye.") + twiml.hangup()));
  }
  const from = normalizePhone(p.From, member.country);
  const callSid = p.CallSid ?? "";

  // S1: the member calling their own Guardline number gets the advisor.
  if (from === member.phone) return xml(relayTwiml(await createCall(member, from, to, callSid, "advisor"), member, "advisor"));

  // Screening paused by a guardian (PAUSE command): ring through.
  if (!member.protectionEnabled) return xml(directDial(member));

  const contact = await db.getContact(member.memberId, from);
  if (contact?.list === "allow") {
    await logQuickOutcome(member, from, to, callSid, "allowlisted", contact.label);
    return xml(directDial(member));
  }
  if (contact?.list === "block") {
    await logQuickOutcome(member, from, to, callSid, "blocked_list", contact.label);
    return xml(twiml.response(twiml.say(`Sorry, ${member.firstName} isn't taking calls from this number. Goodbye.`) + twiml.hangup()));
  }

  // S3: community intelligence + caller ID signals.
  const reports = isWithheld(from) ? 0 : await db.getCommunityReports(from);
  if (reports >= config.communityAutoReject) {
    const call = await logQuickOutcome(member, from, to, callSid, "auto_rejected", undefined, reports);
    await notifyGuardians(member, guardianAlertText(call, member)).catch(() => {});
    return xml(twiml.response(twiml.say("Sorry, this call can't be completed. Goodbye.") + twiml.hangup()));
  }

  let lineType: string | undefined;
  if (config.enableLookup && !isWithheld(from)) {
    const s = await getSecrets();
    lineType = await lookupLineType({ accountSid: s.twilioAccountSid, authToken: s.twilioAuthToken }, from);
  }
  const callId = await createCall(member, from, to, callSid, "screening", { reports, lineType });
  return xml(relayTwiml(callId, member, "screening"));
}

async function createCall(
  member: Member,
  from: string,
  to: string,
  callSid: string,
  mode: CallMode,
  extra: { reports?: number; lineType?: string } = {},
): Promise<string> {
  const prior =
    mode === "advisor"
      ? { score: 0, signals: [] as string[] }
      : priorSignals({
          withheld: isWithheld(from),
          foreign: !sameCountry(from, member.country),
          communityReports: extra.reports ?? 0,
          lineType: extra.lineType,
        });
  const t = { connect: config.thresholdConnect, high: config.thresholdHigh };
  const call: CallRecord = {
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
    callerTurns: 0,
    language: mode === "advisor" ? member.language : config.language,
  };
  await db.putCall(call);
  await db.putCallRef(member.memberId, toCallRef(call)); // shows up live on the dashboard
  return call.callId;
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
    priorSignals: [],
    communityReports: reports,
    risk: {
      score: outcome === "allowlisted" ? 0 : 100,
      band: outcome === "allowlisted" ? "low" : "high",
      rulesScore: 0,
      llmScore: null,
      flags: reports ? [`Reported ${reports}x by other Guardline families`] : [],
      critical: false,
    },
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

function directDial(member: Member): string {
  if (config.demoMode && !member.phone) {
    return twiml.response(twiml.say(`Demo: this caller is trusted and would ring straight through to ${member.firstName}.`) + twiml.hangup());
  }
  return twiml.response(twiml.dial({ number: member.phone, callerId: member.shieldNumber, timeout: 25 }));
}
