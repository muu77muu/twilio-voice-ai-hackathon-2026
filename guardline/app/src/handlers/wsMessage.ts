import type { APIGatewayProxyResult, APIGatewayProxyWebsocketEventV2 } from "aws-lambda";
import * as db from "../lib/db.js";
import { config } from "../lib/config.js";
import { claude } from "../lib/llm.js";
import { relaySender } from "../lib/relay.js";
import { notifyGuardians } from "../lib/notify.js";
import { applyPinResult, runTurn, type SessionDeps } from "../agent/session.js";
import { attemptPin, pinMarker } from "../agent/pin.js";
import { advisorGreeting } from "../agent/prompts.js";

/** Messages ConversationRelay sends us. */
type Inbound =
  | { type: "setup"; sessionId: string; callSid: string; from: string; to: string; customParameters?: Record<string, string> }
  | { type: "prompt"; voicePrompt: string; lang?: string; last: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt: string; durationUntilInterruptMs: number }
  | { type: "dtmf"; digit: string }
  | { type: "info"; name?: string }
  | { type: "error"; description: string };

const ok: APIGatewayProxyResult = { statusCode: 200, body: "" };

/**
 * $default — every ConversationRelay message. API Gateway invokes this Lambda once per
 * message, concurrently, so per-call state lives in DynamoDB (see session.ts for how
 * interrupts cancel an in-flight reply).
 */
export async function handler(event: APIGatewayProxyWebsocketEventV2): Promise<APIGatewayProxyResult> {
  // Never let an exception escape: API Gateway would push an error frame onto the live call.
  try {
    return await handle(event);
  } catch (err) {
    console.error("wsMessage failed", err);
    return ok;
  }
}

async function handle(event: APIGatewayProxyWebsocketEventV2): Promise<APIGatewayProxyResult> {
  const connectionId = event.requestContext.connectionId;
  let msg: Inbound;
  try {
    msg = JSON.parse(event.body ?? "{}");
  } catch {
    return ok;
  }

  if (msg.type === "setup") {
    const callId = msg.customParameters?.callId;
    if (!callId) return ok;
    try {
      await db.bindConnection(connectionId, callId); // fails unless $connect verified the signature
      await db.updateCall(callId, { callSid: msg.callSid });
    } catch (err) {
      console.warn("setup rejected", err);
    }
    return ok;
  }

  const conn = await db.getConnection(connectionId);
  if (!conn?.callId) return ok;
  const callId = conn.callId;

  switch (msg.type) {
    case "prompt": {
      if (!msg.last || !msg.voicePrompt?.trim()) return ok;
      const call = await db.getCall(callId, true);
      if (!call || call.handoff) return ok; // session already ending
      const member = await db.getMember(call.memberId);
      if (!member) return ok;
      await runTurn(deps(connectionId), { callId, member, userText: msg.voicePrompt.trim() });
      return ok;
    }

    case "interrupt": {
      const call = await db.getCall(callId, true);
      if (!call?.activeTurnId) return ok;
      const heard = msg.utteranceUntilInterrupt ?? "";
      // Tell the in-flight turn (if any) to stop, and record what the caller actually heard.
      await db.updateCall(callId, { interruptedTurnId: call.activeTurnId, interruptedUtterance: heard });
      // If that turn already finished and was saved, fix up the stored assistant message instead.
      if (call.lastAssistantSk && call.completedTurnId === call.activeTurnId) {
        await db.truncateTranscriptEntry(callId, call.lastAssistantSk, heard).catch(() => {});
      }
      return ok;
    }

    case "dtmf": {
      // Keypad PIN entry (advisor mode): digits are buffered as separate items, '#' submits.
      // The digits are checked by code and never reach the transcript or the model.
      if (/^[0-9#]$/.test(msg.digit)) {
        const call = await db.getCall(callId, true);
        if (!call || call.mode !== "advisor" || call.handoff) return ok;
        if (msg.digit !== "#") {
          await db.putDtmfDigit(callId, msg.digit);
          return ok;
        }
        const digits = await db.takeDtmfDigits(callId);
        const member = digits && (await db.getMember(call.memberId));
        if (!member) return ok;
        const d = deps(connectionId);
        const result = await attemptPin(db, member.memberId, "member", [digits], member.memberPinHash);
        await applyPinResult(d, callId, member, result);
        // Let the agent carry on naturally (e.g. read out the recent calls once confirmed).
        await runTurn(d, { callId, member, userText: pinMarker(result).replace("PIN entered", "PIN entered on keypad") });
        return ok;
      }
      // Demo shortcut: '*' switches to advisor mode so judges can try workflow S1 from any phone.
      if (config.demoMode && msg.digit === "*") {
        const call = await db.getCall(callId, true);
        const member = call && (await db.getMember(call.memberId));
        if (call && member && call.mode !== "advisor") {
          await db.updateCall(callId, { mode: "advisor" });
          await db.appendTranscript(callId, { role: "user", text: "[pressed * to switch to advisor mode]", ts: Date.now() });
          const sender = relaySender(connectionId);
          const line = `Demo mode: switching to advisor mode, as if you were ${member.firstName}. ${advisorGreeting(member)}`;
          await sender.send({ type: "text", token: line, last: true, interruptible: true });
          await db.appendTranscript(callId, { role: "assistant", text: line, ts: Date.now() });
        }
      }
      return ok;
    }

    case "error":
      console.error("ConversationRelay error", msg.description);
      return ok;

    default:
      return ok;
  }
}

function deps(connectionId: string): SessionDeps {
  return {
    llm: claude,
    sender: relaySender(connectionId),
    store: db,
    notifyGuardians,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
