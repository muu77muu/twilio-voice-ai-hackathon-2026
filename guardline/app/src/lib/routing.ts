import * as db from "./db.js";
import type { Member } from "../types.js";

/**
 * Loop guard. Guardline must only ever ring the member's PRIVATE number. Dialling a number
 * that forwards to Guardline (their old public number, or any Guardline line) would loop the
 * call straight back into screening.
 */
export async function safeToDial(member: Member, number: string): Promise<boolean> {
  if (!number) return false;
  if (number === member.shieldNumber) return false;
  if (member.forwardedNumbers.includes(number)) return false;
  // Any number registered as a Guardline line (for any family) is off limits.
  const owner = await db.getMemberByLine(number, false);
  if (owner) return false;
  return true;
}
