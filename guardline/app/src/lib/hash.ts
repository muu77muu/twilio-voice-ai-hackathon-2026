import { createHash, timingSafeEqual } from "node:crypto";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** PINs are compared digits-only, hashed, in constant time. */
export function pinMatches(spoken: string | undefined, hash: string | undefined): boolean {
  if (!spoken || !hash) return false;
  const a = Buffer.from(sha256Hex(spoken.replace(/\D/g, "")));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function tokenMatches(token: string | undefined, hash: string | undefined): boolean {
  if (!token || !hash) return false;
  const a = Buffer.from(sha256Hex(token));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}
