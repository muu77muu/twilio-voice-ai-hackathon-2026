import * as db from "./db.js";
import { alertGuardiansAboutCaller, guardianAlertText, memberText, shouldAlertGuardians, smsTo } from "./notify.js";
import { isWithheld } from "./phone.js";
import { startVerification } from "./verification.js";
import type { CallRecord, CallRef, Outcome } from "../types.js";

export function toCallRef(c: CallRecord): CallRef {
  return {
    callId: c.callId,
    createdAt: c.createdAt,
    from: c.from,
    outcome: c.outcome,
    decision: c.decision,
    claimedIdentity: c.claimedIdentity,
    purpose: c.purpose,
    message: c.message,
    summary: c.summary,
    evidence: c.evidence,
    mode: c.mode,
    organisation: c.organisation,
    verification: c.verification && {
      status: c.verification.status,
      orgName: c.verification.orgName,
      method: c.verification.method,
      simulated: c.verification.simulated,
      detail: c.verification.detail,
      reference: c.verification.reference,
    },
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
  // A caller who hangs up mid-screening while looking high risk is still worth flagging.
  if (call.outcome === "abandoned" && call.decision === "high_risk") call.outcome = "blocked";
  // A pending verification outlives the call.
  if (call.outcome === "abandoned" && call.verification && ["pending", "handed_to_member"].includes(call.verification.status)) {
    call.outcome = "verifying";
  }

  await db.updateCall(callId, { outcome: call.outcome, status: "ended" });
  await db.putCallRef(call.memberId, toCallRef(call));

  // Community intelligence counts distinct families, and only clear high-risk blocks.
  if (call.outcome === "blocked" && call.decision === "high_risk" && !isWithheld(call.from)) {
    await db.addCommunityReport(call.from, member.memberId, call.risk.score);
  }

  const sends: Promise<void>[] = [];
  if (shouldAlertGuardians(call)) sends.push(alertGuardiansAboutCaller(member, call.from, guardianAlertText(call, member)));
  const mt = memberText(call, member);
  const memberPhone = member.phone || member.callerIds[0];
  if (mt && memberPhone) sends.push(smsTo(member, memberPhone, mt));
  await Promise.allSettled(sends);

  if (call.outcome === "verifying") await startVerification(call, member);
}
