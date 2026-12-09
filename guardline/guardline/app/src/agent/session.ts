import { createHash, randomUUID } from "node:crypto";
import type { ContentBlock, LlmClient, MessageParam } from "../lib/llm.js";
import type { RelaySender } from "../lib/relay.js";
import { TokenBuffer } from "../lib/relay.js";
import { config } from "../lib/config.js";
import type { CallRecord, CallRef, Handoff, Member, Outcome, TranscriptEntry } from "../types.js";
import { combineRisk } from "./risk.js";
import {
  advisorGreeting,
  advisorSystemPrompt,
  callContext,
  recentCallsForSpeech,
  screeningGreeting,
  screeningSystemPrompt,
} from "./prompts.js";
import { SILENT_TOOLS, TERMINAL_TOOLS, advisorTools, screeningTools } from "./tools.js";

export interface SessionStore {
  getCall(callId: string, consistent?: boolean): Promise<CallRecord | undefined>;
  updateCall(callId: string, patch: Partial<CallRecord>): Promise<void>;
  startTurn(callId: string, turnId: string): Promise<number>;
  appendTranscript(callId: string, e: TranscriptEntry): Promise<string>;
  getTranscript(callId: string): Promise<TranscriptEntry[]>;
  getVerifiedAgent(orgSlug: string): Promise<{ displayName: string; codeHash: string } | undefined>;
  listCallRefs(memberId: string, limit?: number): Promise<CallRef[]>;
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

export function orgSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(the|pte|ltd|limited|inc|clinic's)\b/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function hashCode(code: string): string {
  return createHash("sha256").update(code.replace(/\D/g, "")).digest("hex");
}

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
  await store.appendTranscript(callId, { role: "user", text: args.userText, ts: Date.now() });

  let call = (await store.getCall(callId, true))!;
  const transcript = await store.getTranscript(callId);
  const isAdvisor = call.mode === "advisor";

  // Re-score risk with the newest caller words before the model speaks.
  if (!isAdvisor) {
    call.risk = rescore(call, transcript);
    await store.updateCall(callId, { risk: call.risk });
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

function rescore(call: CallRecord, transcript: TranscriptEntry[]) {
  const callerText = transcript.filter((t) => t.role === "user").map((t) => t.text).join(" \n ");
  return combineRisk({
    callerText,
    priorScore: call.priorScore,
    priorSignals: call.priorSignals,
    llmScore: call.risk.llmScore,
    llmFlags: call.risk.flags.filter((f) => !call.priorSignals.includes(f)),
    verifiedAgent: !!call.verifiedAgent,
    thresholds: { connect: config.thresholdConnect, high: config.thresholdHigh },
  });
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
      const callerText = transcript.filter((t) => t.role === "user").map((t) => t.text).join(" \n ");
      const risk = combineRisk({
        callerText,
        priorScore: call.priorScore,
        priorSignals: call.priorSignals,
        llmScore,
        llmFlags: redFlags,
        verifiedAgent: !!call.verifiedAgent,
        thresholds,
      });
      return {
        content: `Recorded. Combined risk is now ${risk.score}/100 (${risk.band}).`,
        patch: {
          risk,
          claimedIdentity: str("claimed_identity") ?? call.claimedIdentity,
          purpose: str("stated_purpose") ?? call.purpose,
          callbackNumber: str("callback_number") ?? call.callbackNumber,
          callerIsAi: typeof input.caller_is_ai === "boolean" ? (input.caller_is_ai as boolean) : call.callerIsAi,
        },
      };
    }

    case "verify_ai_agent": {
      const org = str("organisation") ?? "";
      const code = str("code") ?? "";
      const agent = org ? await deps.store.getVerifiedAgent(orgSlug(org)) : undefined;
      if (agent && agent.codeHash === hashCode(code)) {
        const risk = { ...call.risk, score: call.risk.critical ? call.risk.score : Math.min(call.risk.score, 20) };
        risk.band = risk.score >= thresholds.high ? "high" : risk.score >= thresholds.connect ? "medium" : "low";
        return {
          content: `VERIFIED: ${agent.displayName} is a registered AI agent. Treat as legitimate unless it asks for money, codes or app installs. Tell the caller they're verified.`,
          patch: { verifiedAgent: agent.displayName, callerIsAi: true, risk },
        };
      }
      const flags = Array.from(new Set([...call.risk.flags, "Unverified AI caller"]));
      return {
        content: "NOT VERIFIED: organisation/code not found in the registry. Treat the caller as unverified; take a message at most.",
        patch: { callerIsAi: true, risk: { ...call.risk, flags } },
      };
    }

    case "connect_to_member": {
      const allowed = call.risk.score < thresholds.connect && !call.risk.critical;
      if (!allowed) {
        return {
          isError: true,
          content: `REFUSED by policy: risk is ${call.risk.score}/100 (${call.risk.band}). Do not connect. Tell the caller you can't put them through right now and offer to take a message.`,
          patch: {},
        };
      }
      return {
        content: "Connecting.",
        patch: { summary: str("reason") ?? call.summary },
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
      else if (reason === "suspected_scam" || reason === "refused_to_identify" || call.risk.band === "high") outcome = "blocked";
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
      await deps.notifyGuardians(
        member,
        `${urgent ? "URGENT: " : ""}${config.appName}: ${member.firstName} called for scam advice. ${summary}${urgent ? " Please call them now." : ""}`,
      );
      return { content: "Family has been sent a text message.", patch: {} };
    }

    case "get_recent_calls": {
      const refs = await deps.store.listCallRefs(member.memberId, 5);
      return { content: recentCallsForSpeech(refs.filter((r) => r.mode !== "advisor")), patch: {} };
    }

    default:
      return { isError: true, content: `Unknown tool ${name}`, patch: {} };
  }
}

export { TERMINAL_TOOLS };
