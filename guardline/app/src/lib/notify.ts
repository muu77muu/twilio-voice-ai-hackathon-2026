import { config, getSecrets } from "./config.js";
import { sendSms } from "./twilio.js";
import { maskPhone } from "./phone.js";
import { DECISION_LABEL } from "../agent/risk.js";
import type { CallRecord, Member } from "../types.js";

export async function smsTo(member: Member, to: string, body: string): Promise<void> {
  if (!to) return;
  const s = await getSecrets();
  await sendSms({ accountSid: s.twilioAccountSid, authToken: s.twilioAuthToken }, member.shieldNumber, to, body);
}

export async function notifyGuardians(member: Member, body: string): Promise<void> {
  await Promise.all(member.guardians.map((g) => smsTo(member, g.phone, body)));
}

/**
 * Alert fatigue control: family is texted for actionable events, not every call.
 * low = every screened call, medium = anything not clearly fine, high = blocks/failures only.
 */
export function shouldAlertGuardians(call: CallRecord): boolean {
  if (call.mode === "advisor") return false; // advisor mode alerts explicitly via notify_guardians
  if (["blocked", "failed", "auto_rejected"].includes(call.outcome)) return true;
  if (call.outcome === "verifying") return false; // the verification result is the actionable message
  if (config.alertLevel === "low") return true;
  if (config.alertLevel === "medium") return call.decision === "uncertain" || call.decision === "high_risk";
  return false;
}

export function guardianAlertText(call: CallRecord, member: Member): string {
  const who = call.claimedIdentity || "Unidentified caller";
  const against = call.evidence.filter((e) => e.kind === "against").slice(0, 3).map((e) => e.text);
  const head =
    call.outcome === "blocked" || call.outcome === "auto_rejected"
      ? `${config.appName} BLOCKED a likely scam call to ${member.firstName}.`
      : call.outcome === "failed"
        ? `${config.appName} could not screen a call to ${member.firstName} (system issue).`
        : call.outcome === "connected"
          ? `${config.appName} connected a call to ${member.firstName}.`
          : `${config.appName} screened a call to ${member.firstName}.`;
  const lines = [
    head,
    `From: ${maskPhone(call.from)} (${who})`,
    call.purpose ? `About: ${call.purpose}` : "",
    `Assessment: ${DECISION_LABEL[call.decision]}`,
    against.length ? `Why: ${against.join("; ")}` : "",
    call.message ? `Message: ${call.message}` : "",
    "Reply DETAILS. To trust/block: TRUST <PIN> or BLOCK <PIN>.",
  ];
  return lines.filter(Boolean).join("\n");
}

export function memberText(call: CallRecord, member: Member): string | undefined {
  if (call.outcome === "message" && call.message) {
    const who = call.claimedIdentity || "Someone";
    const cb = call.callbackNumber ? ` They left ${call.callbackNumber}, but only call back if you know them.` : "";
    return `${config.appName}: ${who} called for you. Message: ${call.message}.${cb}`;
  }
  if (call.outcome === "blocked") {
    const who = call.claimedIdentity ? ` claiming to be ${call.claimedIdentity}` : "";
    return `${config.appName} stopped a suspected scam call${who}. Real officials and banks never ask for money, OTPs or app installs by phone. Unsure? Call ${config.officialHotline}.`;
  }
  if (call.outcome === "verifying" && call.verification?.method === "callback") {
    return `${config.appName}: A caller said they're from ${call.verification.orgName}. We're checking with ${call.verification.orgName} directly and will text you the answer. Please don't call the caller back.`;
  }
  return undefined;
}
