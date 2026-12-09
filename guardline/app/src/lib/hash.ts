import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * PIN hashing: salted scrypt, stored as "scrypt$N$r$p$<salt b64>$<hash b64>".
 * PINs are short (4-8 digits), so a fast unsalted hash could be reversed instantly from a
 * database leak; scrypt with a per-PIN salt makes each guess expensive and rules out
 * precomputed tables. N=2^14, r=8 needs ~16 MB and tens of ms per check, which is fine on Lambda.
 */
const SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 32, saltLen: 16 };
/** Upper bounds when reading parameters back, so a malformed record can't exhaust Lambda memory (<= 64 MB). */
const MAX_N = 1 << 15;
const MAX_R = 8;
const MAX_P = 2;

const digitsOnly = (pin: string) => pin.replace(/\D/g, "");

/** Hashes a PIN (digits only). Synchronous: used by the seed script, not on the call path. */
export function hashPin(pin: string): string {
  const salt = randomBytes(SCRYPT.saltLen);
  const key = scryptSync(digitsOnly(pin), salt, SCRYPT.keyLen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}

function scryptAsync(pin: string, salt: Buffer, keyLen: number, opts: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pin, salt, keyLen, { ...opts, maxmem: 256 * opts.N * opts.r }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** Compares a PIN (digits only) against a stored hash, in constant time. */
export async function pinMatches(pin: string | undefined, stored: string | undefined): Promise<boolean> {
  if (!pin || !stored) return false;
  const candidate = digitsOnly(pin);
  if (!candidate) return false;

  if (stored.startsWith("scrypt$")) {
    const [, n, r, p, saltB64, keyB64] = stored.split("$");
    const N = Number(n);
    const R = Number(r);
    const P = Number(p);
    if (!saltB64 || !keyB64 || !(N > 1 && N <= MAX_N && (N & (N - 1)) === 0) || !(R >= 1 && R <= MAX_R) || !(P >= 1 && P <= MAX_P)) {
      console.error("Malformed PIN hash; refusing to match");
      return false;
    }
    const expected = Buffer.from(keyB64, "base64");
    const actual = await scryptAsync(candidate, Buffer.from(saltB64, "base64"), expected.length, { N, r: R, p: P });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  // Legacy unsalted SHA-256 (records seeded before the scrypt switch). Still accepted so a family
  // isn't locked out between deploying this code and re-seeding; the deploy's seed stage rewrites it.
  if (/^[0-9a-f]{64}$/.test(stored)) {
    console.warn("Legacy SHA-256 PIN hash in use; re-run the seed stage to upgrade it to scrypt");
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
