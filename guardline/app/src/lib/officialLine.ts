import { config } from "./config.js";
import type { Organisation } from "../types.js";

/**
 * How Guardline can reach an organisation's official line to verify a claim.
 *   dial      - a real, independently sourced number: place an outbound verification call
 *   simulated - "sim:<id>" placeholder answered by the demo's simulated desk (DEMO_MODE only)
 *   none      - nothing callable: the member is given the official contact details instead
 *
 * Outside demo mode nothing is ever simulated, so a placeholder number can never produce a
 * fake "verified" / "denied" result.
 */
export type OfficialLine = "dial" | "simulated" | "none";

export function officialLine(org: Pick<Organisation, "officialNumber">): OfficialLine {
  const n = org.officialNumber?.trim() ?? "";
  if (n.startsWith("sim:")) return config.demoMode ? "simulated" : "none";
  return n ? "dial" : "none";
}

/** Synthetic case registers (fictional demo organisations) only answer in demo mode. */
export function registryUsable(org: Pick<Organisation, "registry" | "simulated">): boolean {
  return org.registry && (!org.simulated || config.demoMode);
}
