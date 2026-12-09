/**
 * Seeds a family, starter contacts, the trusted organisation directory and the synthetic
 * case register used by the demo's simulated verification desk.
 * Run by the "seed" stage of the deploy pipeline, or locally:
 *   TABLE_NAME=guardline-dev SHIELD_NUMBER=+1... GUARDIAN_PHONES=+65...,+65... \
 *   DASHBOARD_TOKEN=... GUARDIAN_PIN=123456 MEMBER_PIN=2468 npm run seed -- ../config/seed.example.json
 * Phone numbers, PINs and tokens come from env (GitHub secrets) so they never live in the repo.
 */
import { readFileSync } from "node:fs";
import * as db from "../src/lib/db.js";
import { normalizePhone } from "../src/lib/phone.js";
import { hashPin, sha256Hex } from "../src/lib/hash.js";
import type { Member, Organisation } from "../src/types.js";

interface SeedFile {
  member: Pick<Member, "memberId" | "name" | "firstName" | "pronoun" | "language" | "protectionEnabled" | "country"> & {
    guardianNames?: string[];
  };
  contacts?: { phone: string; list: "allow" | "block"; label?: string }[];
  organisations?: (Omit<Organisation, "slug" | "officialNumber"> & { officialNumber?: string; officialNumberEnv?: string })[];
  cases?: { organisation: string; reference: string; purpose: string }[];
}

const path = process.argv[2] ?? "../config/seed.example.json";
const seed = JSON.parse(readFileSync(path, "utf-8")) as SeedFile;
const cc = seed.member.country;
const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((p) => normalizePhone(p, cc));

const shieldNumber = normalizePhone(required("SHIELD_NUMBER"));
// PRIVATE ring-through number (handset line only Guardline dials). Empty = demo connect is simulated.
const memberPhone = process.env.MEMBER_PHONE ? normalizePhone(process.env.MEMBER_PHONE, cc) : "";
// Numbers the member calls from (recognised for advisor mode). Defaults to the private number.
const callerIds = list(process.env.MEMBER_CALLER_IDS);
if (memberPhone && !callerIds.includes(memberPhone)) callerIds.push(memberPhone);
const forwardedNumbers = list(process.env.MEMBER_PUBLIC_NUMBERS);
const guardianPhones = list(process.env.GUARDIAN_PHONES);

if (forwardedNumbers.includes(memberPhone) || memberPhone === shieldNumber) {
  console.error("MEMBER_PHONE must be the PRIVATE ring-through number, not a number that forwards to Guardline (loop).");
  process.exit(1);
}

const { guardianNames = [], ...rest } = seed.member;
const hash = (v?: string) => (v ? sha256Hex(v) : undefined);
// PINs are short, so they get salted scrypt keyed with the server-side pepper (PIN_PEPPER, also in
// SSM as pin_pepper). The dashboard token is long and random, so SHA-256 is enough.
const pepper = process.env.PIN_PEPPER ?? "";
if (!pepper) console.warn("warning: PIN_PEPPER not set, so PIN hashes are salted but not peppered");
else if (pepper.length < 32) console.warn("warning: PIN_PEPPER should be a long random string (e.g. openssl rand -hex 32)");
const pinHash = (v?: string) => {
  const d = v?.replace(/\D/g, "");
  return d ? hashPin(d, pepper) : undefined;
};
const member: Member = {
  ...rest,
  phone: memberPhone,
  callerIds,
  shieldNumber,
  forwardedNumbers,
  guardians: guardianPhones.map((phone, i) => ({ name: guardianNames[i] ?? `Guardian ${i + 1}`, phone })),
  dashboardTokenHash: hash(process.env.DASHBOARD_TOKEN),
  guardianPinHash: pinHash(process.env.GUARDIAN_PIN),
  memberPinHash: pinHash(process.env.MEMBER_PIN),
};
for (const [k, v] of Object.entries({ DASHBOARD_TOKEN: member.dashboardTokenHash, GUARDIAN_PIN: member.guardianPinHash, MEMBER_PIN: member.memberPinHash })) {
  if (!v) console.warn(`warning: ${k} not set, so that feature stays locked`);
}
if (process.env.GUARDIAN_PIN && !/^\d{6}$/.test(process.env.GUARDIAN_PIN)) console.warn("warning: GUARDIAN_PIN should be exactly 6 digits");
// Spoken PINs are only recognised at 4-8 digits (so a phone number never counts as an attempt).
if (process.env.MEMBER_PIN && !/^\d{4,8}$/.test(process.env.MEMBER_PIN.replace(/\D/g, ""))) console.warn("warning: MEMBER_PIN should be 4-8 digits");

await db.putMember(member);
console.log(
  `member ${member.memberId} -> line ${shieldNumber}; ${member.guardians.length} guardian(s); ` +
    `ring-through ${memberPhone ? "set" : "NOT set (demo connect simulated)"}; ${forwardedNumbers.length} forwarded public number(s)`,
);

for (const c of seed.contacts ?? []) {
  await db.putContact(member.memberId, { ...c, phone: normalizePhone(c.phone, cc) });
}
console.log(`${seed.contacts?.length ?? 0} contact(s)`);

for (const o of seed.organisations ?? []) {
  const { officialNumberEnv, officialNumber, ...org } = o;
  const number = (officialNumberEnv && process.env[officialNumberEnv]) || officialNumber || "";
  await db.putOrganisation({ ...org, slug: db.slugify(o.name), officialNumber: number ? (number.startsWith("sim:") ? number : normalizePhone(number, cc)) : "" });
  console.log(`org ${o.name}: ${number.startsWith("sim:") ? "simulated desk" : number ? "real official number" : "no number"}`);
}

for (const c of seed.cases ?? []) {
  await db.putCaseRecord(db.slugify(c.organisation), c.reference, member.memberId, c.purpose);
}
console.log(`${seed.cases?.length ?? 0} case record(s)`);

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing env ${name}`);
    process.exit(1);
  }
  return v;
}
