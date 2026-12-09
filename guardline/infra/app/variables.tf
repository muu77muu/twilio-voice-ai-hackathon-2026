variable "region" {
  type    = string
  default = "us-east-1"
}

variable "project" {
  type    = string
  default = "guardline"
}

variable "env" {
  type    = string
  default = "dev"
}

variable "state_bucket" {
  description = "Remote state bucket (from bootstrap), used to read foundation outputs."
  type        = string
}

variable "dist_dir" {
  description = "Path to the esbuild output (app/dist) relative to this folder."
  type        = string
  default     = "../../app/dist"
}

variable "app_name" {
  type    = string
  default = "Guardline"
}

variable "llm_provider" {
  description = "anthropic (API key in SSM) or bedrock (IAM)."
  type        = string
  default     = "anthropic"
  validation {
    condition     = contains(["anthropic", "bedrock"], var.llm_provider)
    error_message = "llm_provider must be anthropic or bedrock."
  }
}

variable "llm_model" {
  description = "Use a fast model for live calls. For Bedrock, use the Bedrock model / inference profile ID."
  type        = string
  default     = "claude-haiku-5-5"
}

variable "demo_mode" {
  description = "Judge demo only: enables the '*' advisor shortcut, simulated connect when no member phone is configured, and the simulated verification desk for sim: organisations. Never enable for real families."
  type        = bool
  default     = false
}

variable "default_member_id" {
  description = "Member used when a Guardline number isn't mapped (single-family demo) and on the dashboard."
  type        = string
  default     = "demo-tan"
}

variable "official_hotline" {
  type    = string
  default = "the 1799 ScamShield helpline"
}

variable "threshold_connect" {
  type    = number
  default = 35
}

variable "threshold_high" {
  type    = number
  default = 70
}

variable "community_autoreject" {
  type    = number
  default = 10
}

variable "alert_level" {
  description = "low | medium | high: minimum risk band that triggers a guardian SMS."
  type        = string
  default     = "medium"
}

variable "enable_lookup" {
  description = "Use Twilio Lookup Line Type Intelligence (small per-lookup charge)."
  type        = bool
  default     = false
}

variable "language" {
  type    = string
  default = "en-US"
}

variable "supported_languages" {
  description = "Languages the agent may switch to mid-call. Check Twilio's ConversationRelay language support before adding."
  type        = list(string)
  default     = ["en-US"]
}

variable "tts_provider" {
  description = "Empty = ConversationRelay default (ElevenLabs)."
  type        = string
  default     = ""
}

variable "tts_voice" {
  description = "Empty = provider default voice."
  type        = string
  default     = ""
}

variable "turn_detection" {
  description = "Enable ConversationRelay Smart Turn Detection."
  type        = bool
  default     = false
}

variable "rate_limits" {
  description = <<-EOT
    Overrides for abuse / cost limits (any subset; unset keys use the app defaults):
    callsPerCallerHour (6), strangerSmsRepliesPerDay (1), smsPerFamilyHour (30), alertsPerCallerHour (1),
    verifyCallsPerFamilyDay (10), verifyCallsPerCallerDay (2), verifyCallsPerOrgDay (20), advisorNotifiesPerCall (2).
  EOT
  type        = map(number)
  default     = {}
}

variable "max_caller_turns" {
  description = "Hard limit on caller turns in a screening call; past it the call is wrapped up without the model."
  type        = number
  default     = 8
}

variable "max_advisor_turns" {
  description = "Hard limit on turns in an advisor call (the protected person calling for advice)."
  type        = number
  default     = 20
}
