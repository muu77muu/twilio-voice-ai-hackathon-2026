import { createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { getSecrets, resetSecretsCache } from "./config.js";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * PIN hashing. PINs are short (4-8 digits), so:
 *  - scrypt with a per-PIN salt makes every guess expensive and rules out precomputed tables
 *    (N=2^14, r=8: ~16 MB and tens of ms per check, fine on Lambda);
 *  - a server-side PEPPER (SSM secret pin_pepper, never stored in the database) is mixed in first
 *    with HMAC-SHA256, so someone holding only a database dump can't test guesses at all.
 *
 * Stored formats:
 *   scryptp$<pepperId>$N$r$p$<salt b64>$<hash b64>  peppered (current)
 *   scrypt$N$r$p$<salt b64>$<hash b64>              no pepper configured
 *   <64 hex>                                        legacy unsalted SHA-256
 * pepperId is a short fingerprint of the pepper, so a hash made with an older pepper is recognised
 * (and a warm Lambda with stale cached secrets reloads them) instead of silently failing.
 * Older formats are still accepted; the deploy's seed stage rewrites hashes on every deploy.
 */
const SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 32, saltLen: 16 };
/** Upper bounds when reading parameters back, so a malformed record can't exhaust Lambda memory (<= 64 MB). */
const MAX_N = 1 << 15;
const MAX_R = 8;
const MAX_P = 2;

const digitsOnly = (pin: string) => pin.replace(/\D/g, "");

/** Short public fingerprint of the pepper (not reversible to it for a high-entropy pepper). */
export function pepperId(pepper: string): string {
  return sha256Hex(`guardline-pepper-id:${pepper}`).slice(0, 12);
}

/** The value fed to scrypt: the digits, keyed with the pepper when there is one. */
function scryptInput(digits: string, pepper: string): Buffer {
  return pepper ? createHmac("sha256", pepper).update(digits).digest() : Buffer.from(digits, "utf8");
}

/**
 * Hashes a PIN (digits only). Synchronous: used by the seed script, not on the call path.
 * Pass the pepper (PIN_PEPPER) to produce the peppered format.
 */
export function hashPin(pin: string, pepper = ""): string {
  const salt = randomBytes(SCRYPT.saltLen);
  const key = scryptSync(scryptInput(digitsOnly(pin), pepper), salt, SCRYPT.keyLen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  const params = [SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")];
  return (pepper ? ["scryptp", pepperId(pepper), ...params] : ["scrypt", ...params]).join("$");
}

function scryptAsync(input: Buffer, salt: Buffer, keyLen: number, opts: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(input, salt, keyLen, { ...opts, maxmem: 256 * opts.N * opts.r }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** Where pinMatches gets the current pepper. Replaceable in tests. */
export type PepperSource = (wantedId: string) => Promise<string | undefined>;

/** Current pepper from SSM; reloads secrets once if the cached pepper isn't the one the hash used. */
const ssmPepper: PepperSource = async (wantedId) => {
  let pepper = (await getSecrets()).pinPepper;
  if (pepper && pepperId(pepper) === wantedId) return pepper;
  resetSecretsCache();
  pepper = (await getSecrets()).pinPepper;
  return pepper && pepperId(pepper) === wantedId ? pepper : undefined;
};

/** Compares a PIN (digits only) against a stored hash, in constant time. */
export async function pinMatches(pin: string | undefined, stored: string | undefined, pepperSource: PepperSource = ssmPepper): Promise<boolean> {
  if (!pin || !stored) return false;
  const candidate = digitsOnly(pin);
  if (!candidate) return false;

  const parts = stored.split("$");
  if (parts[0] === "scryptp" || parts[0] === "scrypt") {
    const peppered = parts[0] === "scryptp";
    const [n, r, p, saltB64, keyB64] = peppered ? parts.slice(2) : parts.slice(1);
    const N = Number(n);
    const R = Number(r);
    const P = Number(p);
    if (!saltB64 || !keyB64 || !(N > 1 && N <= MAX_N && (N & (N - 1)) === 0) || !(R >= 1 && R <= MAX_R) || !(P >= 1 && P <= MAX_P)) {
      console.error("Malformed PIN hash; refusing to match");
      return false;
    }
    let pepper = "";
    if (peppered) {
      const found = await pepperSource(parts[1] ?? "");
      if (!found) {
        console.error("PIN hash was made with a pepper this deployment doesn't have; re-run the seed stage");
        return false;
      }
      pepper = found;
    }
    const expected = Buffer.from(keyB64, "base64");
    const actual = await scryptAsync(scryptInput(candidate, pepper), Buffer.from(saltB64, "base64"), expected.length, { N, r: R, p: P });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  // Legacy unsalted SHA-256 (records seeded before the scrypt switch).
  if (/^[0-9a-f]{64}$/.test(stored)) {
    console.warn("Legacy SHA-256 PIN hash in use; re-run the seed stage to upgrade it");
    const a = Buffer.from(sha256Hex(candidate));
    const b = Buffer.from(stored);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  return false;
}

/** Dashboard tokens are long random strings, so a fast hash is appropriate (no brute-force risk). */
export function tokenMatches(token: string | undefined, hash: string | undefined): boolean {
  if (!token || !hash) return false;
  const a = Buffer.from(sha256Hex(token));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}
