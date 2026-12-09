/**
 * Seeds a family (member + guardians), starter contacts and the verified AI agent registry.
 * Run by the "seed" stage of the deploy pipeline, or locally:
 *   TABLE_NAME=guardline-dev SHIELD_NUMBER=+1... MEMBER_PHONE=+65... GUARDIAN_PHONES=+65...,+65... npm run seed -- ../config/seed.example.json
 * Phone numbers come from env (GitHub secrets) so they never live in the repo.
 */
import { readFileSync } from "node:fs";
import * as db from "../src/lib/db.js";
import { hashCode, orgSlug } from "../src/agent/session.js";
import { normalizePhone } from "../src/lib/phone.js";
import type { Member } from "../src/types.js";

interface SeedFile {
  member: Omit<Member, "phone" | "shieldNumber" | "guardians"> & { guardianNames?: string[] };
  contacts?: { phone: string; list: "allow" | "block"; label?: string }[];
  verifiedAgents?: { organisation: string; code: string }[];
}

const path = process.argv[2] ?? "../config/seed.example.json";
const seed = JSON.parse(readFileSync(path, "utf-8")) as SeedFile;

const shieldNumber = normalizePhone(required("SHIELD_NUMBER"));
const memberPhone = process.env.MEMBER_PHONE ? normalizePhone(process.env.MEMBER_PHONE, seed.member.country) : "";
const guardianPhones = (process.env.GUARDIAN_PHONES ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((p) => normalizePhone(p, seed.member.country));

const { guardianNames = [], ...rest } = seed.member;
const member: Member = {
  ...rest,
  phone: memberPhone,
  shieldNumber,
  guardians: guardianPhones.map((phone, i) => ({ name: guardianNames[i] ?? `Guardian ${i + 1}`, phone })),
};

await db.putMember(member);
console.log(`member ${member.memberId} -> line ${shieldNumber}, ${member.guardians.length} guardian(s), member phone ${memberPhone ? "set" : "NOT set (demo connect mode)"}`);

for (const c of seed.contacts ?? []) {
  await db.putContact(member.memberId, { ...c, phone: normalizePhone(c.phone, member.country) });
}
console.log(`${seed.contacts?.length ?? 0} contact(s)`);

for (const a of seed.verifiedAgents ?? []) {
  await db.putVerifiedAgent(orgSlug(a.organisation), a.organisation, hashCode(a.code));
}
console.log(`${seed.verifiedAgents?.length ?? 0} verified agent(s)`);

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing env ${name}`);
    process.exit(1);
  }
  return v;
}
