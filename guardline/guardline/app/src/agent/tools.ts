import type Anthropic from "@anthropic-ai/sdk";
import { config } from "../lib/config.js";

type Tool = Anthropic.Messages.Tool;

export const recordRiskAssessment: Tool = {
  name: "record_risk_assessment",
  description:
    "Silently record your current assessment of the caller. Call at the end of any turn where you learned something new. The caller does not hear this.",
  input_schema: {
    type: "object",
    properties: {
      risk_score: { type: "integer", minimum: 0, maximum: 100, description: "0 = clearly legitimate, 100 = certain scam" },
      claimed_identity: { type: "string", description: "Who the caller says they are, e.g. 'Mr Lim from Sunrise Clinic'" },
      stated_purpose: { type: "string", description: "What the call is about, in a few words" },
      callback_number: { type: "string", description: "Callback number the caller gave, if any" },
      red_flags: { type: "array", items: { type: "string" }, description: "Short phrases describing scam indicators" },
      caller_is_ai: { type: "boolean", description: "True if the caller appears to be an automated/AI agent" },
    },
    required: ["risk_score"],
  },
};

export const verifyAiAgent: Tool = {
  name: "verify_ai_agent",
  description: "Check an automated caller's organisation and verification code against the verified agent registry.",
  input_schema: {
    type: "object",
    properties: {
      organisation: { type: "string" },
      code: { type: "string", description: "Verification code as digits" },
    },
    required: ["organisation", "code"],
  },
};

export const connectToMember: Tool = {
  name: "connect_to_member",
  description: "Put the caller through to the person you're protecting. Only for clearly legitimate callers. Say a short closing line first.",
  input_schema: {
    type: "object",
    properties: { reason: { type: "string", description: "One-line summary for the whisper, e.g. 'Mr Lim from Sunrise Clinic about tomorrow's appointment'" } },
    required: ["reason"],
  },
};

export const takeMessage: Tool = {
  name: "take_message",
  description: "Save a message for the person you're protecting and end the call. Say a short closing line first.",
  input_schema: {
    type: "object",
    properties: {
      caller_name: { type: "string" },
      organisation: { type: "string" },
      message: { type: "string" },
      callback_number: { type: "string" },
    },
    required: ["message"],
  },
};

export const endCall: Tool = {
  name: "end_call",
  description: "End the call. Use for high-risk callers, callers who refuse to identify themselves, or when the conversation is finished. Say a short closing line first.",
  input_schema: {
    type: "object",
    properties: {
      reason: { type: "string", enum: ["suspected_scam", "refused_to_identify", "finished", "other"] },
    },
    required: ["reason"],
  },
};

export const switchLanguage: Tool = {
  name: "switch_language",
  description: "Switch speech recognition and voice to another supported language.",
  input_schema: {
    type: "object",
    properties: { language: { type: "string", description: "BCP-47 code, e.g. zh-CN" } },
    required: ["language"],
  },
};

export const notifyGuardians: Tool = {
  name: "notify_guardians",
  description: "Send the family (guardians) a text message about this situation.",
  input_schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "What happened, in one or two sentences" },
      urgent: { type: "boolean", description: "True if money or credentials may have been lost" },
    },
    required: ["summary"],
  },
};

export const getRecentCalls: Tool = {
  name: "get_recent_calls",
  description: "Get the most recent calls that were screened for the member.",
  input_schema: { type: "object", properties: {} },
};

export function screeningTools(): Tool[] {
  const tools = [recordRiskAssessment, verifyAiAgent, connectToMember, takeMessage, endCall];
  if (config.supportedLanguages.length > 1) tools.push(switchLanguage);
  return tools;
}

export function advisorTools(): Tool[] {
  return [notifyGuardians, getRecentCalls, endCall];
}

/** Tools that terminate the ConversationRelay session. */
export const TERMINAL_TOOLS = new Set(["connect_to_member", "take_message", "end_call"]);
/** Tools whose result the model doesn't need to speak about. */
export const SILENT_TOOLS = new Set(["record_risk_assessment"]);
