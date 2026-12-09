import { config, getSecrets } from "./config.js";
import { sendSms } from "./twilio.js";
import { maskPhone } from "./phone.js";
import type { CallRecord, Member, RiskBand } from "../types.js";

const RANK: Record<RiskBand, number> = { low: 0, medium: 1, high: 2 };

export async function smsTo(member: Member, to: string, body: string): Promise<void> {
  const s = await getSecrets();
  await sendSms({ accountSid: s.twilioAccountSid, authToken: s.twilioAuthToken }, member.shieldNumber, to, body);
}

export async function notifyGuardians(member: Member, body: string): Promise<void> {
  await Promise.all(member.guardians.map((g) => smsTo(member, g.phone, body)));
}

export function shouldAlertGuardians(call: CallRecord): boolean {
  if (call.outcome === "blocked" || call.outcome === "failed" || call.outcome === "auto_rejected") return true;
  if (call.mode === "advisor") return false; // advisor mode alerts explicitly via notify_guardians
  return RANK[call.risk.band] >= RANK[config.alertLevel];
}

export function guardianAlertText(call: CallRecord, member: Member): string {
  const who = call.claimedIdentity || "Unidentified caller";
  const flags = call.risk.flags.slice(0, 3).join("; ");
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
    `Risk: ${call.risk.score}/100 ${call.risk.band.toUpperCase()}`,
    flags ? `Flags: ${flags}` : "",
    call.message ? `Message: ${call.message}` : "",
    "Reply DETAILS, TRUST or BLOCK.",
  ];
  return lines.filter(Boolean).join("\n");
}

export function memberText(call: CallRecord, member: Member): string | undefined {
  if (call.outcome === "message" && call.message) {
    const who = call.claimedIdentity || "Someone";
    const cb = call.callbackNumber ? ` Call back: ${call.callbackNumber}.` : "";
    return `${config.appName}: ${who} called for you. Message: ${call.message}.${cb}`;
  }
  if (call.outcome === "blocked") {
    const who = call.claimedIdentity ? ` claiming to be ${call.claimedIdentity}` : "";
    return `${config.appName} stopped a suspected scam call${who}. Real officials and banks never ask for money, OTPs or app installs by phone. Unsure? Call ${config.officialHotline}.`;
  }
  return undefined;
}
