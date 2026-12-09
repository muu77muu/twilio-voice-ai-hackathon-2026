import type Anthropic from "@anthropic-ai/sdk";
import { config } from "../lib/config.js";

type Tool = Anthropic.Messages.Tool;

export const recordRiskAssessment: Tool = {
  name: "record_risk_assessment",
  description:
    "Silently record what you have learned about the caller. Call at the end of any turn where you learned something new. The caller does not hear this.",
  input_schema: {
    type: "object",
    properties: {
      risk_score: { type: "integer", minimum: 0, maximum: 100, description: "Your concern level: 0 = no scam indicators, 100 = certain scam" },
      claimed_identity: { type: "string", description: "Who the caller says they are, e.g. 'Mr Lim from Harbour Bank'" },
      organisation: { type: "string", description: "Organisation the caller claims to represent, if any" },
      stated_purpose: { type: "string", description: "What the call is about, in a few words" },
      reference: { type: "string", description: "Case / reference number the caller gave, if any" },
      callback_number: { type: "string", description: "Callback number the caller gave (never trusted for verification)" },
      red_flags: { type: "array", items: { type: "string" }, description: "Short phrases describing scam indicators" },
    },
    required: ["risk_score"],
  },
};

export const lookupOrganisation: Tool = {
  name: "lookup_organisation",
  description:
    "Look up an organisation the caller claims to represent in the trusted directory. Returns its category, its OFFICIAL contact details from an independent source, and the verification options. Never use a number the caller gives you.",
  input_schema: {
    type: "object",
    properties: { organisation: { type: "string" } },
    required: ["organisation"],
  },
};

export const verifyClaim: Tool = {
  name: "verify_claim",
  description:
    "Independently verify the caller's claim through the organisation's official channel: checks the case reference if the organisation supports it, otherwise arranges a verification callback to the official number after this call. Use this instead of guessing whether a plausible caller is genuine.",
  input_schema: {
    type: "object",
    properties: {
      organisation: { type: "string" },
      reference: { type: "string", description: "Case / reference number, if the caller gave one" },
      caller_name: { type: "string" },
      claim: { type: "string", description: "What the caller says the call is about, in one line" },
    },
    required: ["organisation", "claim"],
  },
};

export const connectToMember: Tool = {
  name: "connect_to_member",
  description:
    "Put the caller through to the person you're protecting. The system only allows this when the decision state is 'verified' or 'lower risk, unverified'. Say a short closing line first.",
  input_schema: {
    type: "object",
    properties: { reason: { type: "string", description: "One-line summary for the whisper, e.g. 'Ahmad from Kopi Express with a parcel at the door'" } },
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
      reason: { type: "string", enum: ["suspected_scam", "refused_to_identify", "verification_started", "finished", "other"] },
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
  description: "Get the most recent calls screened for the member. Requires the member's PIN (ask them to say it).",
  input_schema: {
    type: "object",
    properties: { pin: { type: "string", description: "The PIN the member said, digits only" } },
    required: ["pin"],
  },
};

export function screeningTools(): Tool[] {
  const tools = [recordRiskAssessment, lookupOrganisation, verifyClaim, connectToMember, takeMessage, endCall];
  if (config.supportedLanguages.length > 1) tools.push(switchLanguage);
  return tools;
}

export function advisorTools(): Tool[] {
  return [lookupOrganisation, notifyGuardians, getRecentCalls, endCall];
}

/** Tools whose result the model doesn't need to speak about. */
export const SILENT_TOOLS = new Set(["record_risk_assessment"]);
