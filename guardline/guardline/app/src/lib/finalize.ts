import * as db from "./db.js";
import { config } from "./config.js";
import { guardianAlertText, memberText, notifyGuardians, shouldAlertGuardians, smsTo } from "./notify.js";
import { isWithheld } from "./phone.js";
import type { CallRecord, CallRef, Outcome } from "../types.js";

export function toCallRef(c: CallRecord): CallRef {
  return {
    callId: c.callId,
    createdAt: c.createdAt,
    from: c.from,
    outcome: c.outcome,
    score: c.risk.score,
    band: c.risk.band,
    claimedIdentity: c.claimedIdentity,
    purpose: c.purpose,
    message: c.message,
    summary: c.summary,
    flags: c.risk.flags,
    mode: c.mode,
    verifiedAgent: c.verifiedAgent,
  };
}

/**
 * Post-call processing. Idempotent: may be triggered by the Relay action callback,
 * the WebSocket $disconnect route, or both.
 */
export async function finalizeCall(callId: string, override?: Outcome): Promise<void> {
  if (!(await db.claimFinalize(callId))) return;
  const call = await db.getCall(callId, true);
  if (!call) return;
  const member = await db.getMember(call.memberId);
  if (!member) return;

  if (override) call.outcome = override;
  if (call.outcome === "screening") call.outcome = call.mode === "advisor" ? "advisor" : "abandoned";
  // A caller who hangs up mid-screening while looking risky is still worth flagging.
  if (call.outcome === "abandoned" && call.risk.band === "high") call.outcome = "blocked";

  await db.updateCall(callId, { outcome: call.outcome, status: "ended" });
  await db.putCallRef(call.memberId, toCallRef(call));

  if (call.outcome === "blocked" && call.risk.score >= config.thresholdHigh && !isWithheld(call.from)) {
    await db.addCommunityReport(call.from, call.risk.score);
  }

  const sends: Promise<void>[] = [];
  if (shouldAlertGuardians(call)) sends.push(notifyGuardians(member, guardianAlertText(call, member)));
  const mt = memberText(call, member);
  if (mt) sends.push(smsTo(member, member.phone, mt));
  await Promise.allSettled(sends);
}
