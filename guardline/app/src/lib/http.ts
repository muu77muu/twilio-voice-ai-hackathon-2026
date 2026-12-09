import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { getSecrets } from "./config.js";
import { validateSignature } from "./twilio.js";

export function formParams(event: APIGatewayProxyEventV2): Record<string, string> {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf-8") : event.body;
  return Object.fromEntries(new URLSearchParams(raw));
}

/** Reconstructs the public URL Twilio requested (HTTP API, $default stage => no stage prefix). */
export function publicUrl(event: APIGatewayProxyEventV2): string {
  const qs = event.rawQueryString ? `?${event.rawQueryString}` : "";
  return `https://${event.requestContext.domainName}${event.rawPath}${qs}`;
}

export function header(event: { headers?: Record<string, string | undefined> }, name: string): string | undefined {
  const h = event.headers ?? {};
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? h[key] : undefined;
}

/** Validates X-Twilio-Signature on a form-encoded webhook. Returns parsed params or null. */
export async function verifiedTwilioParams(event: APIGatewayProxyEventV2): Promise<Record<string, string> | null> {
  const params = formParams(event);
  const { twilioAuthToken } = await getSecrets();
  const ok = validateSignature(twilioAuthToken, header(event, "x-twilio-signature"), publicUrl(event), params);
  if (!ok) {
    console.warn("Rejected request with invalid Twilio signature", event.rawPath);
    return null;
  }
  return params;
}

export function xml(body: string): APIGatewayProxyStructuredResultV2 {
  return { statusCode: 200, headers: { "Content-Type": "text/xml" }, body };
}

export function forbidden(): APIGatewayProxyStructuredResultV2 {
  return { statusCode: 403, body: "Forbidden" };
}
