import type { APIGatewayProxyResult, APIGatewayProxyWebsocketEventV2 } from "aws-lambda";
import * as db from "../lib/db.js";
import { finalizeCall, toCallRef } from "../lib/finalize.js";

/** $disconnect — caller hung up or the session ended. Finalizes the call (idempotent). */
export async function handler(event: APIGatewayProxyWebsocketEventV2): Promise<APIGatewayProxyResult> {
  try {
    const conn = await db.getConnection(event.requestContext.connectionId);
    if (conn?.callId) {
      const call = await db.getCall(conn.callId, true);
      // If the session ended because we handed off to <Dial>, the action handler owns finalization
      // (it knows whether the member answered). Otherwise finalize now.
      if (call && call.handoff?.action !== "connect") await finalizeCall(conn.callId);
      // Connect handoff: show it on the dashboard now, in case the caller hangs up before <Dial>.
      else if (call && !call.finalized) await db.putCallRef(call.memberId, toCallRef({ ...call, outcome: "connected" }));
    }
  } catch (err) {
    console.error("disconnect handling failed", err);
  }
  return { statusCode: 200, body: "bye" };
}
