import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  DeleteCommand,
} from "@aws-sdk/lib-dynamodb";
import { config } from "./config.js";
import type { CallRecord, CallRef, Contact, Member, Organisation, PinGuardState, PinKind, TranscriptEntry, Verification } from "../types.js";

/**
 * Single-table design (keeps DynamoDB inside the always-free provisioned capacity).
 *
 *   PK                      SK                         item
 *   MEMBER#<id>             PROFILE                    Member
 *   LINE#<e164>             MEMBER                     { memberId }   (Guardline number -> member)
 *   PHONE#<e164>            ROLE#<memberId>            { role: guardian|member }
 *   MEMBER#<id>             CONTACT#<e164>             Contact (allow/block)
 *   MEMBER#<id>             CALLREF#<ts>#<callId>      CallRef (dashboard / SMS commands)
 *   CALL#<id>               META                       CallRecord
 *   CALL#<id>               MSG#<ts>#<rand>            TranscriptEntry
 *   CONN#<connectionId>     META                       { callId }
 *   SID#<CallSid>           CALL                       { callId }     (Twilio CallSid -> call)
 *   REPORT#<e164>           COMMUNITY                  { families:Set<memberId>, lastScore, lastSeen } (expires)
 *   ORG#<slug>              DIRECTORY                  Organisation (independently sourced official number)
 *   ORGALIAS#<slug>         DIRECTORY                  { orgSlug }
 *   CASE#<orgSlug>#<ref>    REGISTRY                   { memberId, purpose }  (simulated org case-reference API)
 *   VERIFY#<id>             META                       { callId, memberId, verification }
 *   MEMBER#<id>             PINGUARD#<kind>            PinGuardState  (wrong-PIN rate limiting)
 *   CALL#<id>               DTMF#<seq>                 { digit }      (keypad PIN entry in progress; deleted on #)
 *   RATE#<scope>#<key>      W#<windowStart>            { n }          (fixed-window abuse / cost limits)
 */

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const T = () => config.tableName;
const TTL_DAYS = 30;
const ttl = () => Math.floor(Date.now() / 1000) + TTL_DAYS * 86400;

async function get<T>(pk: string, sk: string, consistent = false): Promise<T | undefined> {
  const res = await doc.send(new GetCommand({ TableName: T(), Key: { pk, sk }, ConsistentRead: consistent }));
  return res.Item as T | undefined;
}

// ---------- Members & roles ----------
export async function getMember(memberId: string): Promise<Member | undefined> {
  return get<Member>(`MEMBER#${memberId}`, "PROFILE");
}

/**
 * Resolves the family for a number that routes into Guardline: the Guardline number itself,
 * or a public number that forwards to it. Falls back to DEFAULT_MEMBER_ID (single-family demo)
 * unless useDefault is false.
 */
export async function getMemberByLine(number: string, useDefault = true): Promise<Member | undefined> {
  if (!number) return undefined;
  const line = await get<{ memberId: string }>(`LINE#${number}`, "MEMBER");
  if (line) return getMember(line.memberId);
  if (useDefault && config.defaultMemberId) return getMember(config.defaultMemberId);
  return undefined;
}

export async function putMember(m: Member): Promise<void> {
  await doc.send(new PutCommand({ TableName: T(), Item: { pk: `MEMBER#${m.memberId}`, sk: "PROFILE", ...m } }));
  for (const line of [m.shieldNumber, ...m.forwardedNumbers]) {
    await doc.send(new PutCommand({ TableName: T(), Item: { pk: `LINE#${line}`, sk: "MEMBER", memberId: m.memberId } }));
  }
  for (const id of m.callerIds) await putRole(id, m.memberId, "member");
  for (const g of m.guardians) await putRole(g.phone, m.memberId, "guardian");
}

export async function setProtection(memberId: string, enabled: boolean): Promise<void> {
  await doc.send(
    new UpdateCommand({
      TableName: T(),
      Key: { pk: `MEMBER#${memberId}`, sk: "PROFILE" },
      UpdateExpression: "SET protectionEnabled = :e",
      ExpressionAttributeValues: { ":e": enabled },
    }),
  );
}

async function putRole(phone: string, memberId: string, role: "guardian" | "member"): Promise<void> {
  await doc.send(new PutCommand({ TableName: T(), Item: { pk: `PHONE#${phone}`, sk: `ROLE#${memberId}`, memberId, role } }));
}

export async function getRoles(phone: string): Promise<{ memberId: string; role: "guardian" | "member" }[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: T(),
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: { ":pk": `PHONE#${phone}`, ":sk": "ROLE#" },
    }),
  );
  return (res.Items ?? []) as { memberId: string; role: "guardian" | "member" }[];
}

// ---------- Contacts ----------
export async function getContact(memberId: string, phone: string): Promise<Contact | undefined> {
  return get<Contact>(`MEMBER#${memberId}`, `CONTACT#${phone}`);
}

export async function putContact(memberId: string, c: Contact): Promise<void> {
  await doc.send(new PutCommand({ TableName: T(), Item: { pk: `MEMBER#${memberId}`, sk: `CONTACT#${c.phone}`, ...c } }));
}

export async function deleteContact(memberId: string, phone: string): Promise<void> {
  await doc.send(new DeleteCommand({ TableName: T(), Key: { pk: `MEMBER#${memberId}`, sk: `CONTACT#${phone}` } }));
}

// ---------- Calls ----------
export async function putCall(c: CallRecord): Promise<void> {
  await doc.send(new PutCommand({ TableName: T(), Item: { pk: `CALL#${c.callId}`, sk: "META", ...c, expiresAt: ttl() } }));
  if (c.callSid) {
    await doc.send(new PutCommand({ TableName: T(), Item: { pk: `SID#${c.callSid}`, sk: "CALL", callId: c.callId, expiresAt: ttl() } }));
  }
}

export async function getCallIdBySid(callSid: string): Promise<string | undefined> {
  const r = await get<{ callId: string }>(`SID#${callSid}`, "CALL");
  return r?.callId;
}

export async function getCall(callId: string, consistent = false): Promise<CallRecord | undefined> {
  return get<CallRecord>(`CALL#${callId}`, "META", consistent);
}

/** Shallow-merge update of top-level CallRecord attributes. */
export async function updateCall(callId: string, patch: Partial<CallRecord>): Promise<void> {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return;
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets = entries.map(([k, v], i) => {
    names[`#k${i}`] = k;
    values[`:v${i}`] = v;
    return `#k${i} = :v${i}`;
  });
  await doc.send(
    new UpdateCommand({
      TableName: T(),
      Key: { pk: `CALL#${callId}`, sk: "META" },
      UpdateExpression: `SET ${sets.join(", ")}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
}

/** Atomically increments callerTurns and claims the active turn. Returns the new turn count. */
export async function startTurn(callId: string, turnId: string): Promise<number> {
  const res = await doc.send(
    new UpdateCommand({
      TableName: T(),
      Key: { pk: `CALL#${callId}`, sk: "META" },
      UpdateExpression: "SET activeTurnId = :t ADD callerTurns :one",
      ExpressionAttributeValues: { ":t": turnId, ":one": 1 },
      ReturnValues: "UPDATED_NEW",
    }),
  );
  return Number(res.Attributes?.callerTurns ?? 1);
}

/** Marks finalized exactly once. Returns true for the caller that wins. */
export async function claimFinalize(callId: string): Promise<boolean> {
  try {
    await doc.send(
      new UpdateCommand({
        TableName: T(),
        Key: { pk: `CALL#${callId}`, sk: "META" },
        UpdateExpression: "SET finalized = :t, #s = :ended",
        ConditionExpression: "attribute_exists(pk) AND (attribute_not_exists(finalized) OR finalized = :f)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":t": true, ":f": false, ":ended": "ended" },
      }),
    );
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

/** Appends a transcript entry and returns its sort key (so it can be truncated on interrupt). */
export async function appendTranscript(callId: string, e: TranscriptEntry): Promise<string> {
  const rand = Math.random().toString(36).slice(2, 6);
  const sk = `MSG#${String(e.ts).padStart(15, "0")}#${rand}`;
  await doc.send(new PutCommand({ TableName: T(), Item: { pk: `CALL#${callId}`, sk, ...e, expiresAt: ttl() } }));
  return sk;
}

export async function truncateTranscriptEntry(callId: string, sk: string, text: string): Promise<void> {
  await doc.send(
    new UpdateCommand({
      TableName: T(),
      Key: { pk: `CALL#${callId}`, sk },
      UpdateExpression: "SET #t = :t, interrupted = :i",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeNames: { "#t": "text" },
      ExpressionAttributeValues: { ":t": text, ":i": true },
    }),
  );
}

export async function getTranscript(callId: string): Promise<TranscriptEntry[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: T(),
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: { ":pk": `CALL#${callId}`, ":sk": "MSG#" },
      ConsistentRead: true,
    }),
  );
  return (res.Items ?? []).map((i) => ({
    role: i.role,
    text: i.text,
    ts: i.ts,
    interrupted: i.interrupted,
  })) as TranscriptEntry[];
}

// ---------- Call refs (dashboard) ----------
export async function putCallRef(memberId: string, ref: CallRef): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: T(),
      Item: {
        pk: `MEMBER#${memberId}`,
        sk: `CALLREF#${String(ref.createdAt).padStart(15, "0")}#${ref.callId}`,
        ...ref,
        expiresAt: ttl(),
      },
    }),
  );
}

export async function listCallRefs(memberId: string, limit = 20): Promise<CallRef[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: T(),
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: { ":pk": `MEMBER#${memberId}`, ":sk": "CALLREF#" },
      ScanIndexForward: false,
      Limit: limit,
    }),
  );
  return (res.Items ?? []) as CallRef[];
}

// ---------- WebSocket connections ----------
export async function putConnection(connectionId: string, callId: string): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: T(),
      Item: { pk: `CONN#${connectionId}`, sk: "META", callId, expiresAt: Math.floor(Date.now() / 1000) + 86400 },
    }),
  );
}

export async function getConnection(connectionId: string): Promise<{ callId?: string; verified?: boolean } | undefined> {
  return get(`CONN#${connectionId}`, "META", true);
}

export async function markConnectionVerified(connectionId: string): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: T(),
      Item: { pk: `CONN#${connectionId}`, sk: "META", verified: true, expiresAt: Math.floor(Date.now() / 1000) + 86400 },
    }),
  );
}

export async function bindConnection(connectionId: string, callId: string): Promise<void> {
  await doc.send(
    new UpdateCommand({
      TableName: T(),
      Key: { pk: `CONN#${connectionId}`, sk: "META" },
      UpdateExpression: "SET callId = :c",
      ConditionExpression: "verified = :t",
      ExpressionAttributeValues: { ":c": callId, ":t": true },
    }),
  );
}

// ---------- Community reports ----------
const REPORT_TTL_DAYS = 90;

/** Number of DISTINCT families that blocked this number as a scam (corroboration, not raw count). */
export async function getCommunityReports(phone: string): Promise<number> {
  const r = await get<{ families?: Set<string> | string[] }>(`REPORT#${phone}`, "COMMUNITY");
  if (!r?.families) return 0;
  return r.families instanceof Set ? r.families.size : r.families.length;
}

export async function addCommunityReport(phone: string, memberId: string, score: number): Promise<void> {
  await doc.send(
    new UpdateCommand({
      TableName: T(),
      Key: { pk: `REPORT#${phone}`, sk: "COMMUNITY" },
      // Reports expire unless refreshed, so a recycled or wrongly reported number recovers.
      UpdateExpression: "ADD families :fam SET lastScore = :s, lastSeen = :now, expiresAt = :exp",
      ExpressionAttributeValues: {
        ":fam": new Set([memberId]),
        ":s": score,
        ":now": Date.now(),
        ":exp": Math.floor(Date.now() / 1000) + REPORT_TTL_DAYS * 86400,
      },
    }),
  );
}

// ---------- Organisation directory + simulated case registry ----------
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(the|pte|ltd|limited|inc|bhd|singapore)\b/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export async function findOrganisation(name: string): Promise<Organisation | undefined> {
  const slug = slugify(name);
  if (!slug) return undefined;
  const direct = await get<Organisation>(`ORG#${slug}`, "DIRECTORY");
  if (direct) return direct;
  const alias = await get<{ orgSlug: string }>(`ORGALIAS#${slug}`, "DIRECTORY");
  return alias ? get<Organisation>(`ORG#${alias.orgSlug}`, "DIRECTORY") : undefined;
}

export async function putOrganisation(o: Organisation): Promise<void> {
  await doc.send(new PutCommand({ TableName: T(), Item: { pk: `ORG#${o.slug}`, sk: "DIRECTORY", ...o } }));
  for (const a of o.aliases) {
    await doc.send(new PutCommand({ TableName: T(), Item: { pk: `ORGALIAS#${slugify(a)}`, sk: "DIRECTORY", orgSlug: o.slug } }));
  }
}

export function normalizeRef(ref: string): string {
  return ref.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export async function getCaseRecord(orgSlug: string, reference: string): Promise<{ memberId: string; purpose: string } | undefined> {
  return get(`CASE#${orgSlug}#${normalizeRef(reference)}`, "REGISTRY");
}

export async function putCaseRecord(orgSlug: string, reference: string, memberId: string, purpose: string): Promise<void> {
  await doc.send(
    new PutCommand({ TableName: T(), Item: { pk: `CASE#${orgSlug}#${normalizeRef(reference)}`, sk: "REGISTRY", memberId, purpose } }),
  );
}

// ---------- Verification tasks ----------
export async function putVerificationTask(v: Verification, callId: string, memberId: string): Promise<void> {
  await doc.send(
    new PutCommand({ TableName: T(), Item: { pk: `VERIFY#${v.id}`, sk: "META", callId, memberId, verification: v, expiresAt: ttl() } }),
  );
}

export async function getVerificationTask(id: string): Promise<{ callId: string; memberId: string; verification: Verification } | undefined> {
  return get(`VERIFY#${id}`, "META", true);
}

// ---------- PIN rate limiting ----------
export async function getPinGuard(memberId: string, kind: PinKind): Promise<PinGuardState | undefined> {
  return get<PinGuardState>(`MEMBER#${memberId}`, `PINGUARD#${kind}`, true);
}

export async function putPinGuard(memberId: string, kind: PinKind, state: PinGuardState): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: T(),
      Item: { pk: `MEMBER#${memberId}`, sk: `PINGUARD#${kind}`, ...state, expiresAt: Math.floor(Date.now() / 1000) + 2 * 86400 },
    }),
  );
}

// ---------- Keypad PIN entry ----------
/**
 * Each keypress is its own item: ConversationRelay DTMF messages arrive as concurrent Lambda
 * invocations, so a read-modify-write buffer would lose digits. Short TTL; removed on submit.
 */
export async function putDtmfDigit(callId: string, digit: string): Promise<void> {
  // An atomic counter fixes the order: keypresses can land in the same millisecond.
  const res = await doc.send(
    new UpdateCommand({
      TableName: T(),
      Key: { pk: `CALL#${callId}`, sk: "META" },
      UpdateExpression: "ADD dtmfSeq :one",
      ExpressionAttributeValues: { ":one": 1 },
      ReturnValues: "UPDATED_NEW",
    }),
  );
  const seq = Number(res.Attributes?.dtmfSeq ?? Date.now());
  const sk = `DTMF#${String(seq).padStart(15, "0")}`;
  await doc.send(
    new PutCommand({ TableName: T(), Item: { pk: `CALL#${callId}`, sk, digit, expiresAt: Math.floor(Date.now() / 1000) + 600 } }),
  );
}

/** Returns the digits typed so far (in order) and deletes them. */
export async function takeDtmfDigits(callId: string): Promise<string> {
  const res = await doc.send(
    new QueryCommand({
      TableName: T(),
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: { ":pk": `CALL#${callId}`, ":sk": "DTMF#" },
      ConsistentRead: true,
    }),
  );
  const items = (res.Items ?? []) as { sk: string; digit: string }[];
  await Promise.all(items.map((i) => doc.send(new DeleteCommand({ TableName: T(), Key: { pk: `CALL#${callId}`, sk: i.sk } }))));
  return items.map((i) => i.digit).join("").slice(-12);
}

// ---------- Rate limits ----------
/** Atomically counts one event in the current fixed window and returns the new count. */
export async function hitRateWindow(scope: string, key: string, windowSec: number): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % windowSec);
  const res = await doc.send(
    new UpdateCommand({
      TableName: T(),
      Key: { pk: `RATE#${scope}#${key}`, sk: `W#${windowStart}` },
      UpdateExpression: "ADD n :one SET expiresAt = :exp",
      ExpressionAttributeValues: { ":one": 1, ":exp": windowStart + windowSec + 3600 },
      ReturnValues: "UPDATED_NEW",
    }),
  );
  return Number(res.Attributes?.n ?? 1);
}
