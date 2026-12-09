/** Minimal TwiML builder helpers (avoids pulling the full Twilio SDK into Lambda bundles). */

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function attrs(a: Record<string, string | number | boolean | undefined>): string {
  return Object.entries(a)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => ` ${k}="${xmlEscape(String(v))}"`)
    .join("");
}

export function response(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;
}

/** Fallback voice for <Say> outside ConversationRelay. */
const SAY_VOICE = "Polly.Joanna-Neural";

export function say(text: string): string {
  return `<Say${attrs({ voice: SAY_VOICE })}>${xmlEscape(text)}</Say>`;
}

export function hangup(): string {
  return "<Hangup/>";
}

/** Rejects without answering: the caller hears busy and no call minutes are billed. */
export function reject(): string {
  return `<Reject reason="busy"/>`;
}

export function pause(seconds: number): string {
  return `<Pause length="${seconds}"/>`;
}

export function dial(opts: {
  number: string;
  callerId?: string;
  action?: string;
  timeout?: number;
  whisperUrl?: string;
}): string {
  const num = `<Number${attrs({ url: opts.whisperUrl })}>${xmlEscape(opts.number)}</Number>`;
  return `<Dial${attrs({ callerId: opts.callerId, action: opts.action, timeout: opts.timeout })}>${num}</Dial>`;
}

export interface RelayOptions {
  wsUrl: string;
  actionUrl: string;
  welcomeGreeting: string;
  language: string;
  ttsProvider?: string;
  voice?: string;
  hints?: string[];
  turnDetection?: boolean;
  extraLanguages?: string[];
  parameters: Record<string, string>;
}

export function conversationRelay(o: RelayOptions): string {
  const langs = (o.extraLanguages ?? [])
    .filter((l) => l !== o.language)
    .map((code) => `<Language${attrs({ code })}/>`)
    .join("");
  const params = Object.entries(o.parameters)
    .map(([name, value]) => `<Parameter${attrs({ name, value })}/>`)
    .join("");
  const relay =
    `<ConversationRelay${attrs({
      url: o.wsUrl,
      welcomeGreeting: o.welcomeGreeting,
      welcomeGreetingInterruptible: "any",
      language: o.language,
      ttsProvider: o.ttsProvider,
      voice: o.voice,
      interruptible: "any",
      dtmfDetection: "true",
      hints: o.hints?.join(","),
      turnDetection: o.turnDetection ? "true" : undefined,
    })}>` +
    langs +
    params +
    `</ConversationRelay>`;
  return `<Connect${attrs({ action: o.actionUrl })}>${relay}</Connect>`;
}

export function message(text: string): string {
  return `<Message>${xmlEscape(text)}</Message>`;
}
