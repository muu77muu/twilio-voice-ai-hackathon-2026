import { normalizePhone } from "../lib/phone.js";

export type Command =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "details" }
  | { kind: "trust"; phone?: string }
  | { kind: "block"; phone?: string }
  | { kind: "remove"; phone: string }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "unknown"; text: string };

/** Parses guardian/member SMS commands (workflow M3). Case-insensitive, tolerant of extra words. */
export function parseCommand(body: string, defaultCountry = "65"): Command {
  const text = body.trim();
  const [word = "", ...rest] = text.split(/\s+/);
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
      return { kind: "trust", phone };
    case "BLOCK":
    case "SCAM":
      return { kind: "block", phone };
    case "REMOVE":
    case "UNBLOCK":
    case "UNTRUST":
      return phone ? { kind: "remove", phone } : { kind: "unknown", text };
    case "PAUSE":
    case "OFF":
      return { kind: "pause" };
    case "RESUME":
    case "ON":
      return { kind: "resume" };
    default:
      return { kind: "unknown", text };
  }
}

export const HELP_TEXT = [
  "Guardline commands:",
  "DETAILS - last call in full",
  "TRUST [number] - always put through",
  "BLOCK [number] - always reject",
  "REMOVE number - clear a number",
  "PAUSE / RESUME - screening off/on",
  "STATUS - protection + recent calls",
].join("\n");
