import type { APIGatewayProxyResult, APIGatewayProxyWebsocketEventV2 } from "aws-lambda";
import { config, getSecrets } from "../lib/config.js";
import { header } from "../lib/http.js";
import { validateSignature } from "../lib/twilio.js";
import * as db from "../lib/db.js";

type ConnectEvent = APIGatewayProxyWebsocketEventV2 & { headers?: Record<string, string | undefined> };

/**
 * $connect — ConversationRelay opens the WebSocket. Twilio signs the handshake with
 * X-Twilio-Signature computed over the exact wss:// URL in the TwiML (no params).
 * Unsigned / forged connections are rejected before any message is processed.
 */
export async function handler(event: ConnectEvent): Promise<APIGatewayProxyResult> {
  const { twilioAuthToken } = await getSecrets();
  const signature = header(event, "x-twilio-signature");
  if (!validateSignature(twilioAuthToken, signature, config.wsUrl)) {
    console.warn("Rejected WebSocket connection: bad signature");
    return { statusCode: 403, body: "Forbidden" };
  }
  await db.markConnectionVerified(event.requestContext.connectionId);
  return { statusCode: 200, body: "ok" };
}
