import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import * as db from "../lib/db.js";
import { config } from "../lib/config.js";
import { forbidden, verifiedTwilioParams, xml } from "../lib/http.js";
import { isWithheld, maskPhone, normalizePhone } from "../lib/phone.js";
import * as twiml from "../lib/twiml.js";
import { HELP_TEXT, PRIVILEGED, parseCommand } from "../agent/commands.js";
import { DECISION_LABEL } from "../agent/risk.js";
import { LOCK_ALERT, attemptPin, pinLocked } from "../agent/pin.js";
import { notifyGuardians } from "../lib/notify.js";
import { hitLimit } from "../lib/rateLimit.js";
import type { CallRef, Member } from "../types.js";

/** POST /twilio/sms — guardian / member SMS commands (workflow M3). */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const p = await verifiedTwilioParams(event);
  if (!p) return forbidden();

  const reply = (text: string) => xml(twiml.response(twiml.message(text)));
  const from = normalizePhone(p.From);
  const to = normalizePhone(p.To);

  const line = await db.getMemberByLine(to);
  const roles = await db.getRoles(from);
  const role = roles.find((r) => r.memberId === line?.memberId) ?? roles[0];
  if (!role) {
    // Each auto-reply is a paid text: answer an unknown number at most once a day.
    if (!(await hitLimit("strangerSmsRepliesPerDay", from)).allowed) return xml(twiml.response(""));
    return reply(`This is ${config.appName}, a call-screening service. This number only accepts commands from registered family members.`);
  }
  const member = (line?.memberId === role.memberId ? line : await db.getMember(role.memberId)) as Member | undefined;
  if (!member) return reply("Account not found.");
  const isGuardian = role.role === "guardian";

  const cmd = parseCommand(p.Body ?? "", member.country);
  if (PRIVILEGED.has(cmd.kind)) {
    if (!isGuardian) return reply("Only family guardians can change protection settings.");
    const pin = "pin" in cmd ? cmd.pin : undefined;
    const lockedMsg = "Too many wrong family PINs. Commands are locked for 1 hour. Your family has been told.";
    if (!pin) {
      // No PIN at all isn't counted as a guess, but a locked account says so.
      if (await pinLocked(db, member.memberId, "guardian")) return reply(lockedMsg);
      return reply(`That needs your 6-digit family PIN at the end, e.g. "${cmd.kind.toUpperCase()} 123456".`);
    }
    const r = await attemptPin(db, member.memberId, "guardian", [pin], member.guardianPinHash);
    if (r.result === "locked") return reply(lockedMsg);
    if (r.result === "wrong") {
      if (r.justLocked) {
        await notifyGuardians(member, LOCK_ALERT.guardian(member.firstName, config.appName, maskPhone(from))).catch(() => {});
        return reply(lockedMsg);
      }
      return reply("That family PIN isn't right. Please check it and try again.");
    }
  }
  const recent = await db.listCallRefs(member.memberId, 5);
  const lastScreened = recent.find((r) => r.mode === "screening" && !isWithheld(r.from));

  switch (cmd.kind) {
    case "help":
      return reply(HELP_TEXT);

    case "status": {
      const lines = recent.slice(0, 3).map(describe);
      return reply(
        `${config.appName} is ${member.protectionEnabled ? "ON" : "PAUSED"} for ${member.firstName}.\n` +
          (lines.length ? `Recent:\n${lines.join("\n")}` : "No recent calls."),
      );
    }

    case "details": {
      const r = recent.find((x) => x.mode === "screening");
      if (!r) return reply("No screened calls yet.");
      return reply(
        [
          describe(r),
          r.purpose ? `About: ${r.purpose}` : "",
          `Assessment: ${DECISION_LABEL[r.decision]}`,
          ...r.evidence.slice(0, 5).map((e) => `${e.kind === "for" ? "+" : e.kind === "against" ? "-" : "·"} ${e.text}`),
          r.verification ? `Verification with ${r.verification.orgName}: ${r.verification.status}` : "",
          r.message ? `Message: ${r.message}` : "",
          `Number: ${r.from}`,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    case "trust":
    case "block": {
      const target = cmd.phone ?? lastScreened?.from;
      if (!target) return reply(`No number to ${cmd.kind}. Send ${cmd.kind.toUpperCase()} followed by a number.`);
      const label = cmd.phone ? undefined : lastScreened?.claimedIdentity;
      await db.putContact(member.memberId, { phone: target, list: cmd.kind === "trust" ? "allow" : "block", label });
      return reply(
        cmd.kind === "trust"
          ? `OK. ${target}${label ? ` (${label})` : ""} is now a trusted contact: they get a quick identity check instead of full screening.`
          : `OK. ${target}${label ? ` (${label})` : ""} is blocked for ${member.firstName}.`,
      );
    }

    case "remove":
      await db.deleteContact(member.memberId, cmd.phone);
      return reply(`OK. ${cmd.phone} removed from ${member.firstName}'s lists.`);

    case "pause":
    case "resume":
      await db.setProtection(member.memberId, cmd.kind === "resume");
      return reply(
        cmd.kind === "resume"
          ? `${config.appName} is back ON for ${member.firstName}.`
          : `${config.appName} is PAUSED for ${member.firstName}. All calls ring through. Send RESUME to turn it back on.`,
      );

    default:
      return reply(`Sorry, I didn't understand that.\n${HELP_TEXT}`);
  }
}

function describe(r: CallRef): string {
  const when = new Date(r.createdAt).toLocaleString("en-SG", {
    timeZone: "Asia/Singapore",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
  return `${when} ${maskPhone(r.from)} ${r.claimedIdentity ?? ""} - ${r.outcome} (${DECISION_LABEL[r.decision]})`.replace(/\s+/g, " ");
}
