import { test } from "node:test";
import assert from "node:assert/strict";
import { hashPin, pinMatches, sha256Hex, tokenMatches } from "../src/lib/hash.js";

test("hashPin produces salted scrypt hashes", () => {
  const a = hashPin("2468");
  const b = hashPin("2468");
  assert.match(a, /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.notEqual(a, b, "a fresh salt each time");
  assert.ok(!a.includes(sha256Hex("2468")), "no unsalted digest inside");
});

test("pinMatches verifies scrypt hashes, digits only", async () => {
  const h = hashPin("24-68");
  assert.equal(await pinMatches("2468", h), true);
  assert.equal(await pinMatches("2 4 6 8", h), true);
  assert.equal(await pinMatches("2469", h), false);
  assert.equal(await pinMatches("", h), false);
  assert.equal(await pinMatches("abc", h), false);
  assert.equal(await pinMatches("2468", undefined), false);
});

test("legacy SHA-256 PIN hashes still verify until re-seeded", async () => {
  const legacy = sha256Hex("482193");
  assert.equal(await pinMatches("482193", legacy), true);
  assert.equal(await pinMatches("482194", legacy), false);
});

test("malformed or oversized scrypt records never match (and can't exhaust memory)", async () => {
  const parts = hashPin("2468").split("$");
  const salt = parts[4];
  const key = parts[5];
  const record = (n: string, k = key) => ["scrypt", n, "8", "1", salt, k].join("$");
  assert.equal(await pinMatches("2468", record("16384")), true, "control: well-formed record matches");
  assert.equal(await pinMatches("2468", record("1048576")), false, "N above the cap");
  assert.equal(await pinMatches("2468", record("16383")), false, "N not a power of two");
  assert.equal(await pinMatches("2468", record("16384", "")), false, "missing key");
  assert.equal(await pinMatches("2468", "plaintext-2468"), false, "unknown format");
});

test("dashboard tokens keep a fast SHA-256 comparison", () => {
  assert.equal(tokenMatches("dash-token", sha256Hex("dash-token")), true);
  assert.equal(tokenMatches("other", sha256Hex("dash-token")), false);
});
