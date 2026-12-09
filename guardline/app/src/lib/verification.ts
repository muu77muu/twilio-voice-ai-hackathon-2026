import * as db from "./db.js";
import { config, getSecrets } from "./config.js";
import { createOutboundCall } from "./twilio.js";
import { notifyGuardians, smsTo } from "./notify.js";
import { safeToDial } from "./routing.js";
import { officialLine } from "./officialLine.js";
import { hitLimit } from "./rateLimit.js";
import type { LimitName } from "./config.js";
import { toCallRef } from "./finalize.js";
import { buildEvidence, decisionState } from "../agent/risk.js";
import type { CallRecord, Member, Organisation, VerificationStatus } from "../types.js";

/**
 * After a screened call ends with a verification in progress, carry it out:
 *  - callback + real official number  -> Guardline phones the organisation (IVR: press 1/2/3)
 *  - callback + "sim:" number         -> DEMO_MODE: simulated desk resolved from the case register;
 *                                        otherwise reported as unconfirmed (never a fake result)
 *  - member_callback                   -> the member and family get the OFFICIAL contact details
 */
export async function startVerification(call: CallRecord, member: Member): Promise<void> {
  const v = call.verification;
  if (!v) return;
  const org = v.orgSlug ? await db.findOrganisation(v.orgName) : undefined;

  if (v.method === "member_callback" && v.status === "handed_to_member") {
    const how = org ? org.officialContactText : "the number on your card, letter or the official website";
    const text = `${config.appName}: Someone claiming to be from ${v.orgName} called about "${v.claim}". It couldn't be verified. If you want to follow up, contact ${v.orgName} yourself using ${how}. Never use a number the caller gave.`;
    await Promise.allSettled([smsTo(member, member.phone || member.callerIds[0] || "", text), notifyGuardians(member, text)]);
    return;
  }
  if (v.method !== "callback" || v.status !== "pending" || !org) return;

  await db.putVerificationTask(v, call.callId, member.memberId);

  const line = officialLine(org);
  if (line === "none") {
    // Nothing callable (e.g. a placeholder number outside demo mode). Never invent a result:
    // report it as unconfirmed and point the family to the official channel.
    await resolveVerification(v.id, "unresolved", "No official number on file to call");
    return;
  }
  if (line === "simulated") {
    // DEMO_MODE only: a simulated verification desk answers from the synthetic case register.
    const record = v.reference ? await db.getCaseRecord(org.slug, v.reference) : undefined;
    const genuine = !!record && record.memberId === member.memberId;
    await resolveVerification(
      v.id,
      genuine ? "verified" : "denied",
      genuine ? `Simulated desk: case ${v.reference} is genuine (${record!.purpose})` : `Simulated desk: ${org.name} has no record of calling ${member.firstName}`,
    );
    return;
  }

  if (!(await safeToDial(member, org.officialNumber))) {
    await resolveVerification(v.id, "unresolved", "Official number failed the routing safety check");
    return;
  }
  // Outbound calls cost money and use an organisation's hotline: cap them per organisation (so
  // Guardline can't be used to flood a hotline), per family and per caller. Stops at the first cap hit.
  const caps: [LimitName, string][] = [
    ["verifyCallsPerOrgDay", org.slug],
    ["verifyCallsPerFamilyDay", member.memberId],
    ["verifyCallsPerCallerDay", `${member.memberId}#${call.from}`],
  ];
  for (const [name, key] of caps) {
    if (!(await hitLimit(name, key)).allowed) {
      console.warn("Verification call limit reached", name, key);
      await resolveVerification(v.id, "unresolved", "Daily limit for verification calls reached");
      return;
    }
  }
  const s = await getSecrets();
  const base = `${config.httpBaseUrl}/twilio/verify`;
  const sid = await createOutboundCall(
    { accountSid: s.twilioAccountSid, authToken: s.twilioAuthToken },
    {
      to: org.officialNumber,
      from: member.shieldNumber,
      url: `${base}?step=start&id=${encodeURIComponent(v.id)}`,
      statusCallback: `${base}?step=status&id=${encodeURIComponent(v.id)}`,
    },
  );
  await setStatus(v.id, sid ? "calling" : "unresolved", sid ? undefined : "Could not place the verification call");
}

/** Records the verification result on the call, refreshes the dashboard and tells the family. */
export async function resolveVerification(id: string, status: VerificationStatus, detail: string): Promise<void> {
  const task = await db.getVerificationTask(id);
  if (!task) return;
  const call = await db.getCall(task.callId, true);
  const member = await db.getMember(task.memberId);
  if (!call || !member || !call.verification) return;
  if (["verified", "denied", "unresolved"].includes(call.verification.status)) return; // already resolved

  const verification = { ...call.verification, status, detail, resolvedAt: Date.now() };
  const updated: CallRecord = { ...call, verification };
  updated.decision = decisionState(updated, { connect: config.thresholdConnect, high: config.thresholdHigh });
  updated.evidence = buildEvidence(updated);
  await db.updateCall(call.callId, { verification, decision: updated.decision, evidence: updated.evidence });
  await db.putVerificationTask(verification, call.callId, member.memberId);
  await db.putCallRef(member.memberId, toCallRef(updated));

  if (status === "denied") await db.addCommunityReport(call.from, member.memberId, 90).catch(() => {});

  const org = await db.findOrganisation(verification.orgName);
  const text = verificationText(updated, member, org);
  await Promise.allSettled([smsTo(member, member.phone || member.callerIds[0] || "", text), notifyGuardians(member, text)]);
}

async function setStatus(id: string, status: VerificationStatus, detail?: string): Promise<void> {
  if (status === "unresolved") return resolveVerification(id, status, detail ?? "");
  const task = await db.getVerificationTask(id);
  if (!task) return;
  const call = await db.getCall(task.callId, true);
  if (!call?.verification) return;
  const verification = { ...call.verification, status, detail };
  await db.updateCall(call.callId, { verification, evidence: buildEvidence({ ...call, verification }) });
  await db.putVerificationTask(verification, call.callId, task.memberId);
}

export function verificationText(call: CallRecord, member: Member, org?: Organisation): string {
  const v = call.verification!;
  const who = v.callerName || call.claimedIdentity || "the caller";
  const ref = v.reference ? ` (ref ${v.reference})` : "";
  const sim = v.simulated ? " [demo: simulated desk]" : "";
  const official = org?.officialContactText ?? "the number on the card or official website";
  switch (v.status) {
    case "verified":
      return `${config.appName}: ${v.orgName} CONFIRMED they called ${member.firstName} about "${v.claim}"${ref}.${sim} To respond safely, call ${v.orgName} on ${official}, not the caller's number.`;
    case "denied":
      return `${config.appName}: ${v.orgName} says they did NOT call ${member.firstName}. ${who} was likely a scammer.${sim} No action needed. Reply DETAILS for more.`;
    default:
      return `${config.appName}: Couldn't confirm the call from "${v.orgName}" (${v.detail ?? "no answer"}).${sim} If it matters, contact ${v.orgName} on ${official}. Never use the number the caller gave.`;
  }
}
