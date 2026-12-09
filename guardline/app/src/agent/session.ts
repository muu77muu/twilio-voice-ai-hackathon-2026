import { randomUUID } from "node:crypto";
import type { ContentBlock, LlmClient, MessageParam } from "../lib/llm.js";
import type { RelaySender } from "../lib/relay.js";
import { TokenBuffer } from "../lib/relay.js";
import { config } from "../lib/config.js";
import type { CallRecord, CallRef, Handoff, Member, Organisation, Outcome, TranscriptEntry, Verification } from "../types.js";
import { SENSITIVE_CATEGORIES } from "../types.js";
import { DECISION_LABEL, buildEvidence, canConnect, combineRisk, decisionState, impliedCategory } from "./risk.js";
import { officialLine, registryUsable } from "../lib/officialLine.js";
import {
  advisorGreeting,
  advisorSystemPrompt,
  callContext,
  recentCallsForSpeech,
  screeningGreeting,
  screeningSystemPrompt,
} from "./prompts.js";
import { SILENT_TOOLS, advisorTools, screeningTools } from "./tools.js";
import { LOCK_ALERT, type PinResult, type PinStore, pinLocked, processSpokenPin } from "./pin.js";

export interface SessionStore extends PinStore {
  getCall(callId: string, consistent?: boolean): Promise<CallRecord | undefined>;
  updateCall(callId: string, patch: Partial<CallRecord>): Promise<void>;
  startTurn(callId: string, turnId: string): Promise<number>;
  appendTranscript(callId: string, e: TranscriptEntry): Promise<string>;
  getTranscript(callId: string): Promise<TranscriptEntry[]>;
  listCallRefs(memberId: string, limit?: number): Promise<CallRef[]>;
  findOrganisation(name: string): Promise<Organisation | undefined>;
  getCaseRecord(orgSlug: string, reference: string): Promise<{ memberId: string; purpose: string } | undefined>;
}

export interface SessionDeps {
  llm: LlmClient;
  sender: RelaySender;
  store: SessionStore;
  notifyGuardians(member: Member, text: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** How often (ms) to poll for interruption / superseding turns. */
  pollMs?: number;
}

const MAX_ROUNDS = 4;

/** Rough TTS duration so we don't end the session mid-sentence. */
export function estimateSpeechMs(text: string): number {
  return Math.min(9000, 700 + text.length * 65);
}

/** Builds Claude messages from the transcript, merging consecutive same-role entries. */
export function buildMessages(transcript: TranscriptEntry[], greeting: string): MessageParam[] {
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const e of transcript) {
    const text = e.interrupted ? `${e.text} [interrupted by caller]` : e.text;
    if (!text.trim()) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === e.role) prev.text += " " + text;
    else out.push({ role: e.role, text });
  }
  // The welcome greeting is spoken by ConversationRelay itself; give the model that context.
  if (out[0]?.role !== "user") out.unshift({ role: "user", text: "[call connected]" });
  out[0]!.text = `[You already greeted the caller with: "${greeting}"]\n${out[0]!.text}`;
  return out.map((m) => ({ role: m.role, content: m.text }));
}

/**
 * Runs one caller turn: stream Claude's reply to ConversationRelay, execute tools, enforce
 * safety policy, and hand off the call when the agent decides to connect / take a message / end.
 */
export async function runTurn(deps: SessionDeps, args: { callId: string; member: Member; userText: string }): Promise<void> {
  const { store, sender, llm } = deps;
  const { callId, member } = args;
  const turnId = randomUUID();
  const turn = await store.startTurn(callId, turnId);

  // Advisor mode: a spoken PIN is checked here, by code, and redacted before the utterance is
  // stored or sent to the model. Claude never sees the digits.
  let userText = args.userText;
  const before = await store.getCall(callId, true);
  if (before?.mode === "advisor") {
    const r = await processSpokenPin(store, member.memberId, userText, member.memberPinHash, !!before.awaitingPin);
    userText = r.text;
    if (r.attempt) await applyPinResult(deps, callId, member, r.attempt);
  }
  await store.appendTranscript(callId, { role: "user", text: userText, ts: Date.now() });

  let call = (await store.getCall(callId, true))!;
  const transcript = await store.getTranscript(callId);
  const isAdvisor = call.mode === "advisor";

  // Re-assess with the newest caller words before the model speaks (deterministic layer).
  if (!isAdvisor) {
    Object.assign(call, reassess(call, transcript));
    await store.updateCall(callId, pick(call));
  }

  // Hard turn limit, enforced in code (the prompt only asks the model to wrap up). Past it the
  // model isn't called again: a fixed closing line plays and the call is handed off.
  const cap = isAdvisor ? config.maxAdvisorTurns : config.maxCallerTurns;
  if (turn > cap) {
    if (!call.handoff) await forceWrapUp(deps, call, member, cap); // already ending: don't repeat the goodbye
    return;
  }

  // --- interruption / superseded-turn detection (cheap polling of the call record) ---
  let stopped = false;
  const controller = new AbortController();
  const poll = setInterval(async () => {
    try {
      const c = await store.getCall(callId, true);
      if (c && (c.activeTurnId !== turnId || c.interruptedTurnId === turnId)) {
        stopped = true;
        controller.abort();
      }
    } catch {
      /* ignore transient errors */
    }
  }, deps.pollMs ?? 300);

  const buffer = new TokenBuffer(sender, () => stopped);
  const greeting = isAdvisor ? advisorGreeting(member) : screeningGreeting(member);
  const system = isAdvisor ? advisorSystemPrompt(member) : screeningSystemPrompt(member);
  const context = callContext(call, member, turn);
  const tools = isAdvisor ? advisorTools() : screeningTools();
  const messages = buildMessages(transcript, greeting);

  let handoff: Handoff | undefined;
  let outcome: Outcome | undefined;
  const patch: Partial<CallRecord> = {};

  try {
    for (let round = 0; round < MAX_ROUNDS && !stopped; round++) {
      const result = await llm.stream({ system, context, messages, tools }, (t) => buffer.push(t), controller.signal);
      const toolUses = result.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use");
      if (toolUses.length === 0) break;

      const toolResults: { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }[] = [];
      for (const tu of toolUses) {
        const r = await executeTool(deps, call, member, tu.name, (tu.input ?? {}) as Record<string, unknown>);
        Object.assign(patch, r.patch);
        Object.assign(call, r.patch);
        if (r.handoff) {
          handoff = r.handoff;
          outcome = r.outcome;
        }
        toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: r.content, ...(r.isError ? { is_error: true } : {}) });
      }
      if (handoff) break;
      const allSilent = toolUses.every((t) => SILENT_TOOLS.has(t.name));
      if (allSilent && buffer.text.trim()) break; // already spoke; assessment needs no follow-up speech
      messages.push({ role: "assistant", content: result.content });
      messages.push({ role: "user", content: toolResults });
    }
  } catch (err) {
    if (!stopped) {
      console.error("LLM turn failed", err);
      buffer.push(
        isAdvisor
          ? " Sorry, I'm having trouble on my side. Please call your family or the 1799 helpline if you're worried. Goodbye."
          : ` Sorry, I'm having a little trouble on my end. I'll let ${member.firstName} know you called. Goodbye.`,
      );
      handoff = { action: isAdvisor ? "end" : "message", callId, reason: "system_error" };
      outcome = isAdvisor ? "advisor" : "message";
      patch.message = patch.message ?? "Caller could not be fully screened (system error).";
    }
  } finally {
    clearInterval(poll);
  }

  await buffer.finish(!stopped);
  const spoken = buffer.text.trim();

  // Persist what the assistant said. If the caller cut in mid-reply, keep only what was heard.
  const latest = await store.getCall(callId, true);
  const interruptedHere = latest?.interruptedTurnId === turnId;
  const assistantText = interruptedHere ? latest?.interruptedUtterance ?? spoken : spoken;
  if (assistantText) {
    const sk = await store.appendTranscript(callId, {
      role: "assistant",
      text: assistantText,
      ts: Date.now(),
      interrupted: interruptedHere || undefined,
    });
    patch.lastAssistantSk = sk;
    patch.completedTurnId = turnId;
  }

  if (handoff) {
    patch.handoff = handoff;
    patch.outcome = outcome;
  }
  if (Object.keys(patch).length) await store.updateCall(callId, patch);

  if (handoff) {
    // Let the closing line finish playing, then end the Relay session.
    // Twilio then requests the <Connect action> URL with HandoffData.
    await deps.sleep(estimateSpeechMs(spoken));
    await sender.send({ type: "end", handoffData: JSON.stringify(handoff) });
  }
}

const T = () => ({ connect: config.thresholdConnect, high: config.thresholdHigh });

/** Recomputes risk, implied category, decision state and evidence from the current call state. */
export function reassess(call: CallRecord, transcript: TranscriptEntry[], llmScore = call.risk.llmScore, llmFlags?: string[]): Pick<CallRecord, "risk" | "claimedCategory" | "decision" | "evidence"> {
  const callerText = transcript.filter((t) => t.role === "user").map((t) => t.text).join(" \n ");
  const risk = combineRisk({
    callerText,
    priorScore: call.priorScore,
    priorSignals: call.priorSignals,
    llmScore,
    llmFlags: llmFlags ?? call.risk.flags.filter((f) => !call.priorSignals.includes(f)),
    verified: call.verification?.status === "verified",
    thresholds: T(),
  });
  // Directory category wins; otherwise infer from what the caller said (doesn't depend on the LLM).
  const claimedCategory = call.claimedCategory ?? impliedCategory(callerText);
  const next = { ...call, risk, claimedCategory };
  return { risk, claimedCategory, decision: decisionState(next, T()), evidence: buildEvidence(next) };
}

function pick(c: CallRecord): Partial<CallRecord> {
  return { risk: c.risk, claimedCategory: c.claimedCategory, decision: c.decision, evidence: c.evidence };
}

interface ToolOutcome {
  content: string;
  isError?: boolean;
  patch: Partial<CallRecord>;
  handoff?: Handoff;
  outcome?: Outcome;
}

async function executeTool(
  deps: SessionDeps,
  call: CallRecord,
  member: Member,
  name: string,
  input: Record<string, unknown>,
): Promise<ToolOutcome> {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string).trim() : undefined);
  const thresholds = { connect: config.thresholdConnect, high: config.thresholdHigh };

  switch (name) {
    case "record_risk_assessment": {
      const llmScore = Math.max(0, Math.min(100, Number(input.risk_score ?? 0)));
      const redFlags = Array.isArray(input.red_flags) ? (input.red_flags as unknown[]).map(String).slice(0, 6) : [];
      const transcript = await deps.store.getTranscript(call.callId);
      // If the model names an organisation, classify it deterministically: directory first,
      // then keyword hints on the name ("... Bank" -> bank), so sensitive policy can't be skipped.
      const orgName = str("organisation");
      let claimedCategory = call.claimedCategory;
      let organisation = call.organisation ?? orgName;
      if (orgName && !claimedCategory) {
        const org = await deps.store.findOrganisation(orgName);
        claimedCategory = org?.category ?? impliedCategory(orgName);
        if (org) organisation = org.name;
      }
      const updated: CallRecord = {
        ...call,
        claimedCategory,
        claimedIdentity: str("claimed_identity") ?? call.claimedIdentity,
        organisation,
        purpose: str("stated_purpose") ?? call.purpose,
        reference: str("reference") ?? call.reference,
        callbackNumber: str("callback_number") ?? call.callbackNumber,
      };
      const re = reassess(updated, transcript, llmScore, redFlags);
      return {
        content: `Recorded. Decision state: ${DECISION_LABEL[re.decision]}.`,
        patch: {
          ...re,
          claimedIdentity: updated.claimedIdentity,
          organisation: updated.organisation,
          claimedCategory: re.claimedCategory,
          purpose: updated.purpose,
          reference: updated.reference,
          callbackNumber: updated.callbackNumber,
        },
      };
    }

    case "lookup_organisation": {
      const name = str("organisation") ?? "";
      const org = name ? await deps.store.findOrganisation(name) : undefined;
      if (!org) {
        return {
          content: `"${name}" is not in the trusted directory. If it's a bank, government agency, insurer or telco, treat it as sensitive and unverified: don't connect. ${member.firstName} can contact them using the number on their card, letter or official website.`,
          patch: {},
        };
      }
      const updated: CallRecord = { ...call, organisation: org.name, claimedCategory: org.category };
      const transcript = await deps.store.getTranscript(call.callId);
      const re = call.mode === "advisor" ? {} : reassess(updated, transcript);
      const sensitive = SENSITIVE_CATEGORIES.has(org.category);
      const canCall = org.verification === "callback" && officialLine(org) !== "none";
      return {
        content: [
          `Directory: ${org.name} (${org.category}${sensitive ? ", SENSITIVE: never connect unless verified" : ""}).`,
          `Official contact: ${org.officialContactText}.`,
          registryUsable(org) ? "Supports case-reference verification." : "",
          canCall
            ? `${config.appName} can call its official number to verify.`
            : org.verification !== "none"
              ? `${member.firstName} should contact it directly on the official number.`
              : "",
          org.notes ?? "",
          org.simulated && config.demoMode ? "(Demo organisation; its verification desk is simulated.)" : "",
        ].filter(Boolean).join(" "),
        patch: { organisation: org.name, claimedCategory: org.category, ...re },
      };
    }

    case "verify_claim": {
      const name = str("organisation") ?? call.organisation ?? "";
      const reference = str("reference") ?? call.reference;
      const claim = str("claim") ?? call.purpose ?? "unspecified";
      const org = name ? await deps.store.findOrganisation(name) : undefined;
      const base = { id: randomUUID(), claim, callerName: str("caller_name") ?? call.claimedIdentity, reference, createdAt: Date.now() };

      let v: Verification;
      let content: string;
      if (!org) {
        v = { ...base, orgSlug: "", orgName: name || "the organisation", method: "member_callback", status: "handed_to_member" };
        content = `Can't verify "${name}" directly: it's not in the directory. Tell the caller ${member.firstName} will contact the organisation through its official channels, take their details, then end the call with reason verification_started.`;
      } else {
        const sim = !!org.simulated;
        // Synthetic registers (fictional demo organisations) are only consulted in demo mode.
        const record = registryUsable(org) && reference ? await deps.store.getCaseRecord(org.slug, reference) : undefined;
        const line = officialLine(org);
        if (record && record.memberId === member.memberId) {
          v = { ...base, orgSlug: org.slug, orgName: org.name, method: "registry", status: "verified", simulated: sim, resolvedAt: Date.now(), detail: record.purpose };
          content = `VERIFIED: ${org.name} confirms reference ${reference} is a genuine case for ${member.firstName} (${record.purpose}). Tell the caller they're verified. You may connect.`;
        } else if (org.verification === "callback" && line !== "none") {
          v = { ...base, orgSlug: org.slug, orgName: org.name, method: "callback", status: "pending", simulated: line === "simulated", detail: reference ? "reference not found in registry" : undefined };
          content = `${reference ? `Reference ${reference} could not be confirmed. ` : ""}A verification call to ${org.name}'s official number will be made right after this call, and ${member.firstName}'s family will be told the result. Explain this briefly to the caller, then call end_call with reason verification_started.`;
        } else {
          v = { ...base, orgSlug: org.slug, orgName: org.name, method: "member_callback", status: "handed_to_member", simulated: sim };
          content = `${member.firstName} will be given ${org.name}'s official contact details to call back. Tell the caller, then end the call with reason verification_started.`;
        }
      }
      const updated: CallRecord = { ...call, verification: v, organisation: org?.name ?? (call.organisation || name), claimedCategory: org?.category ?? call.claimedCategory };
      const transcript = await deps.store.getTranscript(call.callId);
      const re = reassess(updated, transcript);
      return { content: `${content} Decision state: ${DECISION_LABEL[re.decision]}.`, patch: { verification: v, organisation: updated.organisation, claimedCategory: updated.claimedCategory, ...re } };
    }

    case "connect_to_member": {
      // Deterministic policy: the model's request is checked against the decision state,
      // which the model cannot set directly.
      const state = decisionState(call, thresholds);
      if (!canConnect(state)) {
        const sensitive = call.claimedCategory && SENSITIVE_CATEGORIES.has(call.claimedCategory);
        return {
          isError: true,
          content: `REFUSED by policy: decision state is "${DECISION_LABEL[state]}". ${
            state === "high_risk"
              ? "Close the call politely."
              : sensitive
                ? "Sensitive organisation claims must be verified first: use verify_claim, or take a message."
                : "Use verify_claim or take a message instead."
          } Tell the caller you can't put them through right now.`,
          patch: {},
        };
      }
      // No private ring-through number: outside demo mode there is nobody to bridge to, so never
      // tell the caller they're being connected.
      if (!member.phone && !config.demoMode) {
        return {
          isError: true,
          content: `Can't connect: ${member.firstName} has no ring-through line set up. Take a message instead (name, reason, callback number).`,
          patch: {},
        };
      }
      return {
        content: "Connecting.",
        patch: { summary: str("reason") ?? call.summary, decision: state },
        handoff: { action: "connect", callId: call.callId, reason: str("reason") },
        outcome: "connected",
      };
    }

    case "take_message": {
      const parts = [str("caller_name"), str("organisation")].filter(Boolean).join(", ");
      const msg = str("message") ?? "";
      return {
        content: "Message saved.",
        patch: {
          message: msg,
          claimedIdentity: call.claimedIdentity ?? (parts || undefined),
          callbackNumber: str("callback_number") ?? call.callbackNumber,
        },
        handoff: { action: "message", callId: call.callId },
        outcome: "message",
      };
    }

    case "end_call": {
      const reason = str("reason") ?? "finished";
      let outcome: Outcome;
      if (call.mode === "advisor") outcome = "advisor";
      else if (reason === "suspected_scam" || reason === "refused_to_identify" || call.decision === "high_risk") outcome = "blocked";
      else if (call.verification && ["pending", "handed_to_member"].includes(call.verification.status)) outcome = "verifying";
      else outcome = call.message ? "message" : "ended";
      return { content: "Ending call.", patch: {}, handoff: { action: "end", callId: call.callId, reason }, outcome };
    }

    case "switch_language": {
      const lang = str("language") ?? "";
      if (!config.supportedLanguages.includes(lang)) {
        return { isError: true, content: `Unsupported language. Supported: ${config.supportedLanguages.join(", ")}`, patch: {} };
      }
      await deps.sender.send({ type: "language", ttsLanguage: lang, transcriptionLanguage: lang });
      return { content: `Switched to ${lang}. Continue in that language.`, patch: { language: lang } };
    }

    case "notify_guardians": {
      const summary = str("summary") ?? "Asked for help with a possible scam.";
      const urgent = input.urgent === true;
      const sent = call.guardianNotifies ?? 0;
      if (sent >= config.limits.advisorNotifiesPerCall) {
        return { isError: true, content: "The family has already been texted about this call. Tell them their family already has the message.", patch: {} };
      }
      await deps.notifyGuardians(
        member,
        `${urgent ? "URGENT: " : ""}${config.appName}: ${member.firstName} called for scam advice. ${summary}${urgent ? " Please call them now." : ""}`,
      );
      return { content: "Family has been sent a text message.", patch: { guardianNotifies: sent + 1 } };
    }

    case "get_recent_calls": {
      // The PIN is verified by code (keypad or redacted speech), never passed through the model.
      if (!call.pinVerified) {
        if (await pinLocked(deps.store, member.memberId, "member")) {
          return { isError: true, content: "PIN entry is locked after too many wrong attempts. Don't share call details. Suggest they ask their family.", patch: {} };
        }
        return {
          isError: true,
          content: "PIN not confirmed yet. Ask them to type their PIN on the phone keypad and then press the hash key, or to say it. Never repeat the PIN back.",
          patch: { awaitingPin: true },
        };
      }
      const refs = await deps.store.listCallRefs(member.memberId, 6);
      return { content: recentCallsForSpeech(refs.filter((r) => r.mode !== "advisor")), patch: {} };
    }

    default:
      return { isError: true, content: `Unknown tool ${name}`, patch: {} };
  }
}


/** Records a PIN attempt's outcome on the call and alerts the family when entry gets locked. */
export async function applyPinResult(
  deps: Pick<SessionDeps, "store" | "notifyGuardians">,
  callId: string,
  member: Member,
  r: PinResult,
): Promise<void> {
  if (r.result === "ok") {
    await deps.store.updateCall(callId, { pinVerified: true, awaitingPin: false });
  } else if (r.result === "wrong" && r.justLocked) {
    await deps.store.updateCall(callId, { awaitingPin: false });
    await deps.notifyGuardians(member, LOCK_ALERT.member(member.firstName, config.appName)).catch(() => {});
  }
}

/**
 * Ends a call that has gone past its turn limit, without the model. The outcome follows the
 * call's state: high risk is blocked, a pending verification stays pending, otherwise the
 * caller's details are passed on as a message.
 */
async function forceWrapUp(deps: SessionDeps, call: CallRecord, member: Member, cap: number): Promise<void> {
  const { store, sender } = deps;
  let line: string;
  let handoff: Handoff;
  let outcome: Outcome;
  const patch: Partial<CallRecord> = {};

  if (call.mode === "advisor") {
    line = `We've been talking for a while, so I'll let you go now. If you're still worried, please call your family or ${config.officialHotline}. Goodbye.`;
    handoff = { action: "end", callId: call.callId, reason: "turn_limit" };
    outcome = "advisor";
  } else if (call.decision === "high_risk") {
    line = `I'm not able to help with that. Genuine organisations can contact ${member.firstName} through official channels. Goodbye.`;
    handoff = { action: "end", callId: call.callId, reason: "turn_limit" };
    outcome = "blocked";
  } else if (call.verification && ["pending", "handed_to_member"].includes(call.verification.status)) {
    line = `Thanks for your patience. We'll confirm this through official channels and ${member.firstName}'s family will be told the result. Goodbye.`;
    handoff = { action: "end", callId: call.callId, reason: "turn_limit" };
    outcome = "verifying";
  } else {
    line = `Thanks for your patience. I'll pass your details on to ${member.firstName}. If it's important, they'll get back to you. Goodbye.`;
    handoff = { action: "message", callId: call.callId, reason: "turn_limit" };
    outcome = "message";
    const who = [call.claimedIdentity, call.purpose && `about ${call.purpose}`].filter(Boolean).join(", ");
    patch.message = call.message ?? `Call ended after ${cap} turns without a clear outcome${who ? `: ${who}` : ""}.`;
  }

  // Not interruptible: the closing line must be heard in full.
  await sender.send({ type: "text", token: line, last: true, interruptible: false });
  const sk = await store.appendTranscript(call.callId, { role: "assistant", text: line, ts: Date.now() });
  await store.updateCall(call.callId, { ...patch, handoff, outcome, lastAssistantSk: sk, completedTurnId: call.activeTurnId });
  await deps.sleep(estimateSpeechMs(line));
  await sender.send({ type: "end", handoffData: JSON.stringify(handoff) });
}
