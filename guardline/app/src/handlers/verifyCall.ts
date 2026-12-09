import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import * as db from "../lib/db.js";
import { config } from "../lib/config.js";
import { forbidden, verifiedTwilioParams, xml } from "../lib/http.js";
import { resolveVerification } from "../lib/verification.js";
import * as twiml from "../lib/twiml.js";

/**
 * Outbound verification call to an organisation's OFFICIAL number (workflow S2).
 *   POST /twilio/verify?step=start&id=..   TwiML read to whoever answers at the organisation
 *   POST /twilio/verify?step=result&id=..  their keypress: 1 genuine, 2 not us, 3 unsure
 *   POST /twilio/verify?step=status&id=..  call status callback (no answer / busy / no keypress)
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const p = await verifiedTwilioParams(event);
  if (!p) return forbidden();
  const step = event.queryStringParameters?.step;
  const id = event.queryStringParameters?.id ?? "";
  const task = await db.getVerificationTask(id);
  if (!task) return xml(twiml.response(twiml.hangup()));
  const v = task.verification;

  if (step === "start") {
    const member = await db.getMember(task.memberId);
    const when = new Date(v.createdAt).toLocaleTimeString("en-SG", { timeZone: "Asia/Singapore", hour: "numeric", minute: "2-digit" });
    const script =
      `Hello, this is ${config.appName}, an automated call-screening service, calling on behalf of your customer, ${member?.name ?? "a customer"}. ` +
      `At ${when} today, someone identifying as ${v.callerName ?? "a staff member"} from ${v.orgName} phoned them about: ${v.claim}` +
      (v.reference ? `, reference ${v.reference.split("").join(" ")}` : "") +
      `. If your organisation made this call, press 1. If it did not, press 2. If you're not sure, press 3.`;
    const action = `${config.httpBaseUrl}/twilio/verify?step=result&id=${encodeURIComponent(id)}`;
    return xml(
      twiml.response(
        `<Gather numDigits="1" timeout="10" action="${twiml.xmlEscape(action)}" method="POST">${twiml.say(script)}${twiml.pause(1)}${twiml.say(script)}</Gather>` +
          twiml.say("No response received. Goodbye.") +
          twiml.hangup(),
      ),
    );
  }

  if (step === "result") {
    const d = p.Digits;
    if (d === "1") await resolveVerification(id, "verified", `${v.orgName} confirmed by phone`);
    else if (d === "2") await resolveVerification(id, "denied", `${v.orgName} denied making the call`);
    else await resolveVerification(id, "unresolved", `${v.orgName} wasn't sure`);
    return xml(twiml.response(twiml.say("Thank you. We've let them know. Goodbye.") + twiml.hangup()));
  }

  if (step === "status") {
    // Ends up here whether or not the result step ran; resolveVerification ignores already-resolved tasks.
    const status = p.CallStatus ?? "unknown";
    await resolveVerification(id, "unresolved", status === "completed" ? "No keypress received" : `Verification call ${status}`);
    return xml(twiml.response(""));
  }

  return xml(twiml.response(twiml.hangup()));
}
