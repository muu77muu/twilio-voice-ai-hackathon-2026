import { pinMatches } from "../lib/hash.js";
import type { PinGuardState, PinKind } from "../types.js";

/**
 * PIN handling, deterministic and outside the model:
 *  - PINs are checked by code, never passed to or through Claude.
 *  - Utterances that contain a PIN attempt are redacted before they're stored or sent to the model.
 *  - Wrong attempts are rate limited per family: PIN_MAX_FAILS within PIN_WINDOW_MS locks entry
 *    for PIN_LOCK_MS. The member PIN (voice) and family PIN (SMS) are counted separately.
 */
export const PIN_MAX_FAILS = 5;
export const PIN_WINDOW_MS = 60 * 60 * 1000;
export const PIN_LOCK_MS = 60 * 60 * 1000;

export interface PinStore {
  getPinGuard(memberId: string, kind: PinKind): Promise<PinGuardState | undefined>;
  putPinGuard(memberId: string, kind: PinKind, state: PinGuardState): Promise<void>;
}

export type PinResult = { result: "ok" } | { result: "wrong"; justLocked: boolean } | { result: "locked" };

export async function pinLocked(store: PinStore, memberId: string, kind: PinKind, now = Date.now()): Promise<boolean> {
  const g = await store.getPinGuard(memberId, kind);
  return !!g?.lockedUntil && g.lockedUntil > now;
}

/** One PIN attempt (success if any candidate matches). Counts one failure at most. */
export async function attemptPin(
  store: PinStore,
  memberId: string,
  kind: PinKind,
  candidates: string[],
  hash: string | undefined,
  now = Date.now(),
): Promise<PinResult> {
  // Check the lock before hashing: a locked account costs no scrypt work.
  if (await pinLocked(store, memberId, kind, now)) return { result: "locked" };
  return recordAttempt(store, memberId, kind, await anyMatches(candidates, hash), now);
}

async function anyMatches(candidates: string[], hash: string | undefined): Promise<boolean> {
  for (const c of candidates) if (await pinMatches(c, hash)) return true;
  return false;
}

/** Records the outcome of an attempt whose match was already computed. */
async function recordAttempt(store: PinStore, memberId: string, kind: PinKind, matched: boolean, now = Date.now()): Promise<PinResult> {
  const g = await store.getPinGuard(memberId, kind);
  if (g?.lockedUntil && g.lockedUntil > now) return { result: "locked" };

  if (matched) {
    if (g?.fails) await store.putPinGuard(memberId, kind, { fails: 0, windowStart: now });
    return { result: "ok" };
  }

  const fresh = !g || now - g.windowStart > PIN_WINDOW_MS || (g.lockedUntil !== undefined && g.lockedUntil <= now);
  const fails = fresh ? 1 : g.fails + 1;
  const justLocked = fails >= PIN_MAX_FAILS;
  await store.putPinGuard(memberId, kind, {
    fails: justLocked ? 0 : fails,
    windowStart: fresh ? now : g.windowStart,
    lockedUntil: justLocked ? now + PIN_LOCK_MS : undefined,
  });
  return { result: "wrong", justLocked };
}

// ---------- spoken PIN detection + redaction ----------

const WORDS: Record<string, string> = {
  zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
};
const REPEAT: Record<string, number> = { double: 2, triple: 3 };

export interface DigitRun {
  digits: string;
  start: number;
  end: number;
}

/**
 * Finds runs of spoken or written digits: "2468", "24 68", "two four six eight", "double four six".
 * Anything other than spaces / light punctuation between number tokens ends a run.
 */
export function digitRuns(text: string): DigitRun[] {
  const runs: DigitRun[] = [];
  let cur: DigitRun | undefined;
  let repeat = 1;
  let lastEnd = 0;
  for (const m of text.matchAll(/\d+|[a-z]+/gi)) {
    const tok = m[0].toLowerCase();
    const start = m.index!;
    const end = start + m[0].length;
    const gapOk = cur && /^[\s,.\-]*$/.test(text.slice(lastEnd, start));
    const digit = /^\d+$/.test(tok) ? tok : WORDS[tok];
    if (digit !== undefined) {
      if (!cur || !gapOk) {
        if (cur) runs.push(cur);
        cur = { digits: "", start, end };
      }
      cur.digits += digit.length === 1 ? digit.repeat(repeat) : digit;
      cur.end = end;
      repeat = 1;
    } else if (REPEAT[tok] && (!cur || gapOk)) {
      repeat = REPEAT[tok]!;
      if (!cur) cur = { digits: "", start, end };
    } else {
      if (cur?.digits) runs.push(cur);
      cur = undefined;
      repeat = 1;
    }
    lastEnd = end;
  }
  if (cur?.digits) runs.push(cur);
  return runs;
}

const MENTIONS_PIN = /\b(pin|p\s?i\s?n|passcode|pass code|password|security code)\b/i;
/** PIN lengths accepted from speech (keeps a long phone number from counting as an attempt). */
const isPinLength = (d: string) => d.length >= 4 && d.length <= 8;

export interface SpokenPinOutcome {
  /** Utterance with any PIN attempt replaced by a marker the model can act on. */
  text: string;
  /** Present when the utterance contained a PIN attempt. */
  attempt?: PinResult;
}

/**
 * Advisor mode: detects a spoken PIN attempt, checks it, and redacts it.
 * It's an attempt when a 4–8 digit run matches the PIN, or when one appears while a PIN was
 * asked for (awaitingPin) or the utterance mentions a PIN. Other numbers (e.g. a phone number the
 * member is asking about) are left alone.
 */
export async function processSpokenPin(
  store: PinStore,
  memberId: string,
  text: string,
  hash: string | undefined,
  awaitingPin: boolean,
): Promise<SpokenPinOutcome> {
  // At most two runs per utterance are considered: one attempt can't test many guesses.
  const runs = digitRuns(text).filter((r) => isPinLength(r.digits)).slice(0, 2);
  if (!runs.length) return { text };
  const locked = await pinLocked(store, memberId, "member");
  // Hash only when not locked (scrypt is deliberately slow), and only once per run.
  const matched = !locked && (await anyMatches(runs.map((r) => r.digits), hash));
  const isAttempt = matched || awaitingPin || MENTIONS_PIN.test(text);
  if (!isAttempt) return { text };

  const attempt: PinResult = locked ? { result: "locked" } : await recordAttempt(store, memberId, "member", matched);
  return { text: redact(text, runs, pinMarker(attempt)), attempt };
}

export function pinMarker(r: PinResult): string {
  if (r.result === "ok") return "[PIN entered: correct]";
  if (r.result === "locked" || r.justLocked) return "[PIN entry locked after too many wrong attempts; family has been told]";
  return "[PIN entered: incorrect]";
}

function redact(text: string, runs: DigitRun[], marker: string): string {
  let out = text;
  for (const r of [...runs].sort((a, b) => b.start - a.start)) out = out.slice(0, r.start) + marker + out.slice(r.end);
  return out;
}

export const LOCK_ALERT = {
  member: (name: string, app: string) =>
    `${app}: several wrong PINs were entered when asking for ${name}'s call history. PIN entry is locked for 1 hour. If this wasn't ${name}, someone may be trying to get in.`,
  guardian: (name: string, app: string, from: string) =>
    `${app}: several wrong family PINs were sent from ${from} for ${name}'s account. Commands are locked for 1 hour.`,
};
