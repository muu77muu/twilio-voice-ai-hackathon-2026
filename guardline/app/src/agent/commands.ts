import { normalizePhone } from "../lib/phone.js";

export type Command =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "details" }
  | { kind: "trust"; phone?: string; pin?: string }
  | { kind: "block"; phone?: string; pin?: string }
  | { kind: "remove"; phone: string; pin?: string }
  | { kind: "pause"; pin?: string }
  | { kind: "resume"; pin?: string }
  | { kind: "unknown"; text: string };

/** Commands that change protection. These need the guardian PIN, because SMS sender IDs can be spoofed. */
export const PRIVILEGED = new Set<Command["kind"]>(["trust", "block", "remove", "pause", "resume"]);

/**
 * Parses guardian/member SMS commands (workflow M3). Case-insensitive.
 * Privileged commands end with a 6-digit PIN: "BLOCK 482193", "TRUST +6591234567 482193".
 * Six digits can't be confused with a phone number group like "9123 4567".
 */
export function parseCommand(body: string, defaultCountry = "65"): Command {
  const text = body.trim();
  const [word = "", ...rest] = text.split(/\s+/);
  let pin: string | undefined;
  if (rest.length && /^\d{6}$/.test(rest[rest.length - 1]!)) pin = rest.pop();
  const arg = rest.join(" ").trim();
  const phone = arg && arg.replace(/\D/g, "").length >= 5 ? normalizePhone(arg, defaultCountry) : undefined;
  switch (word.toUpperCase().replace(/[^A-Z]/g, "")) {
    case "HELP":
    case "MENU":
    case "COMMANDS":
      return { kind: "help" };
    case "STATUS":
      return { kind: "status" };
    case "DETAILS":
    case "DETAIL":
    case "INFO":
      return { kind: "details" };
    case "TRUST":
    case "ALLOW":
    case "SAFE":
      return { kind: "trust", phone, pin };
    case "BLOCK":
    case "SCAM":
      return { kind: "block", phone, pin };
    case "REMOVE":
    case "UNBLOCK":
    case "UNTRUST":
      return phone ? { kind: "remove", phone, pin } : { kind: "unknown", text };
    case "PAUSE":
    case "OFF":
      return { kind: "pause", pin };
    case "RESUME":
    case "ON":
      return { kind: "resume", pin };
    default:
      return { kind: "unknown", text };
  }
}

export const HELP_TEXT = [
  "Guardline commands:",
  "DETAILS - last call in full",
  "STATUS - protection + recent calls",
  "Need your 6-digit family PIN:",
  "TRUST [number] PIN - shorter check next time",
  "BLOCK [number] PIN - always reject",
  "REMOVE number PIN - clear a number",
  "PAUSE PIN / RESUME PIN - screening off/on",
].join("\n");
