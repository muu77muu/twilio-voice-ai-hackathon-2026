import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import * as db from "../lib/db.js";
import { config } from "../lib/config.js";
import { forbidden, verifiedTwilioParams, xml } from "../lib/http.js";
import { finalizeCall } from "../lib/finalize.js";
import * as twiml from "../lib/twiml.js";
import { safeToDial } from "../lib/routing.js";
import type { Handoff } from "../types.js";

/**
 * POST /twilio/relay-action           — <Connect action>: ConversationRelay session ended
 * POST /twilio/relay-action?step=whisper&callId=..      — played to the member before bridging
 * POST /twilio/relay-action?step=dial-status&callId=..  — <Dial action>: member answered or not
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const p = await verifiedTwilioParams(event);
  if (!p) return forbidden();
  const step = event.queryStringParameters?.step;

  if (step === "whisper") return whisper(event.queryStringParameters?.callId);
  if (step === "dial-status") return dialStatus(event.queryStringParameters?.callId, p.DialCallStatus);

  // --- Relay session ended ---
  let handoff: Handoff | undefined;
  try {
    handoff = p.HandoffData ? (JSON.parse(p.HandoffData) as Handoff) : undefined;
  } catch {
    handoff = undefined;
  }

  // Relay failed (e.g. WebSocket unreachable): degrade gracefully (workflow S5).
  if (!handoff && (p.SessionStatus === "failed" || p.ErrorCode)) {
    console.error("Relay session failed", p.ErrorCode, p.ErrorMessage);
    const callId = p.CallSid ? await db.getCallIdBySid(p.CallSid) : undefined;
    if (callId) await finalizeCall(callId, "failed");
    return xml(
      twiml.response(
        twiml.say("Sorry, the call assistant isn't available right now. Please send a text message to this number instead. Goodbye.") +
          twiml.hangup(),
      ),
    );
  }

  if (!handoff) return xml(twiml.response(twiml.hangup())); // caller hung up

  if (handoff.action === "connect") {
    const call = await db.getCall(handoff.callId, true);
    const member = call && (await db.getMember(call.memberId));
    if (!call || !member) return xml(twiml.response(twiml.hangup()));
    if (!member.phone && !config.demoMode) {
      // No ring-through line and not a demo: never pretend to connect. Pass the details on instead.
      console.error("Connect requested but member has no ring-through number", call.memberId);
      await db.updateCall(call.callId, { message: `Wanted to reach you: ${call.summary || call.claimedIdentity || "caller"}` });
      await finalizeCall(call.callId, "message");
      return xml(twiml.response(twiml.say("Sorry, they can't take your call right now. I've passed on your details. Goodbye.") + twiml.hangup()));
    }
    if (!member.phone) {
      // DEMO_MODE: simulate the bridge so judges can hear the full flow without a real handset.
      await finalizeCall(call.callId, "connected");
      return xml(
        twiml.response(
          twiml.say(`Demo mode: in a live deployment you would now be connected to ${member.firstName}, who hears a short summary of who you are first. Thanks for trying ${config.appName}.`) +
            twiml.hangup(),
        ),
      );
    }
    if (!(await safeToDial(member, member.phone))) {
      // Loop guard: never ring a number that forwards back into Guardline.
      console.error("Refusing to dial: ring-through number routes back into Guardline", call.memberId);
      await db.updateCall(call.callId, { message: `Wanted to reach you: ${call.summary || call.claimedIdentity || "caller"}` });
      await finalizeCall(call.callId, "message");
      return xml(twiml.response(twiml.say("Sorry, they can't take your call right now. I've passed on your details. Goodbye.") + twiml.hangup()));
    }
    const base = `${config.httpBaseUrl}/twilio/relay-action`;
    return xml(
      twiml.response(
        twiml.dial({
          number: member.phone,
          callerId: member.shieldNumber,
          timeout: 25,
          action: `${base}?step=dial-status&callId=${encodeURIComponent(call.callId)}`,
          whisperUrl: `${base}?step=whisper&callId=${encodeURIComponent(call.callId)}`,
        }),
      ),
    );
  }

  await finalizeCall(handoff.callId);
  return xml(twiml.response(twiml.hangup()));
}

async function whisper(callId: string | undefined): Promise<APIGatewayProxyStructuredResultV2> {
  const call = callId ? await db.getCall(callId) : undefined;
  const who = call?.summary || call?.claimedIdentity || "a caller";
  return xml(twiml.response(twiml.say(`${config.appName} here. Connecting you with ${who}.`)));
}

async function dialStatus(callId: string | undefined, status: string | undefined): Promise<APIGatewayProxyStructuredResultV2> {
  if (!callId) return xml(twiml.response(twiml.hangup()));
  if (status === "completed" || status === "answered") {
    await finalizeCall(callId, "connected");
    return xml(twiml.response(twiml.hangup()));
  }
  // Member didn't pick up: keep it as a message so they get the details by SMS.
  const call = await db.getCall(callId, true);
  if (call && !call.message) {
    await db.updateCall(callId, { message: `Tried to reach you: ${call.summary || call.claimedIdentity || "caller"}` });
  }
  await finalizeCall(callId, "message");
  return xml(
    twiml.response(twiml.say("Sorry, they couldn't take your call right now. I've passed on your details. Goodbye.") + twiml.hangup()),
  );
}
