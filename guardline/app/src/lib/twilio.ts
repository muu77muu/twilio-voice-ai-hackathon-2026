import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Twilio request signature (X-Twilio-Signature):
 * base64(HMAC-SHA1(authToken, url + concat(sorted(param keys) each key+value)))
 * For ConversationRelay WebSocket handshakes, params are empty and the url is the
 * exact wss:// URL from the TwiML.
 */
export function computeSignature(authToken: string, url: string, params: Record<string, string> = {}): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha1", authToken).update(Buffer.from(data, "utf-8")).digest("base64");
}

export function validateSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: Record<string, string> = {},
): boolean {
  if (!signature || !authToken) return false;
  const candidates = [url];
  // Twilio may or may not include the default port; accept both forms.
  try {
    const u = new URL(url);
    if (!u.port) {
      const withPort = new URL(url);
      withPort.port = u.protocol === "https:" || u.protocol === "wss:" ? "443" : "80";
      candidates.push(withPort.toString());
    }
  } catch {
    /* ignore */
  }
  const sig = Buffer.from(signature);
  return candidates.some((candidate) => {
    const expected = Buffer.from(computeSignature(authToken, candidate, params));
    return expected.length === sig.length && timingSafeEqual(expected, sig);
  });
}

export interface TwilioCreds {
  accountSid: string;
  authToken: string;
}

function authHeader(c: TwilioCreds): string {
  return "Basic " + Buffer.from(`${c.accountSid}:${c.authToken}`).toString("base64");
}

/** Sends an SMS via the Twilio REST API (no SDK, keeps Lambda bundles small). */
export async function sendSms(c: TwilioCreds, from: string, to: string, body: string): Promise<void> {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${c.accountSid}/Messages.json`, {
    method: "POST",
    headers: { Authorization: authHeader(c), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ From: from, To: to, Body: body.slice(0, 1500) }),
  });
  if (!res.ok) {
    console.error("sendSms failed", res.status, await res.text().catch(() => ""));
  }
}

/** Twilio Lookup v2 Line Type Intelligence (paid per lookup, optional). Returns e.g. "mobile", "nonFixedVoip". */
export async function lookupLineType(c: TwilioCreds, phone: string): Promise<string | undefined> {
  try {
    const res = await fetch(
      `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(phone)}?Fields=line_type_intelligence`,
      { headers: { Authorization: authHeader(c) }, signal: AbortSignal.timeout(1500) },
    );
    if (!res.ok) return undefined;
    const json = (await res.json()) as { line_type_intelligence?: { type?: string } };
    return json.line_type_intelligence?.type;
  } catch {
    return undefined;
  }
}

/** Places an outbound call via the Twilio REST API. Returns the CallSid, or undefined on failure. */
export async function createOutboundCall(
  c: TwilioCreds,
  opts: { to: string; from: string; url: string; statusCallback: string; timeout?: number },
): Promise<string | undefined> {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${c.accountSid}/Calls.json`, {
    method: "POST",
    headers: { Authorization: authHeader(c), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      To: opts.to,
      From: opts.from,
      Url: opts.url,
      Method: "POST",
      StatusCallback: opts.statusCallback,
      StatusCallbackMethod: "POST",
      StatusCallbackEvent: "completed",
      Timeout: String(opts.timeout ?? 25),
    }),
  });
  if (!res.ok) {
    console.error("createOutboundCall failed", res.status, await res.text().catch(() => ""));
    return undefined;
  }
  const json = (await res.json()) as { sid?: string };
  return json.sid;
}
