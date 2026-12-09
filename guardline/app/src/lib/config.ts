import { SSMClient, GetParametersByPathCommand } from "@aws-sdk/client-ssm";

/** Non-secret configuration, injected as Lambda environment variables by Terraform. */
export const config = {
  appName: env("APP_NAME", "Guardline"),
  tableName: env("TABLE_NAME", "guardline-dev"),
  /** wss:// URL exactly as placed in TwiML (used for X-Twilio-Signature validation). */
  wsUrl: env("WS_URL", "wss://localhost/dev"),
  /** https:// management endpoint for postToConnection. */
  wsCallbackUrl: env("WS_CALLBACK_URL", "https://localhost/dev"),
  /** Public base URL of the HTTP API (no trailing slash). */
  httpBaseUrl: env("HTTP_BASE_URL", "https://localhost").replace(/\/$/, ""),
  ssmPrefix: env("SSM_PREFIX", "/guardline/dev"),
  llmProvider: env("LLM_PROVIDER", "anthropic") as "anthropic" | "bedrock",
  llmModel: env("LLM_MODEL", "claude-haiku-5-5"),
  awsRegion: env("AWS_REGION", "us-east-1"),
  /**
   * Off by default. When on: '*' switches any caller to advisor mode, "connect" is simulated if no
   * ring-through number is set, and "sim:" organisations are answered by a simulated desk.
   * When off, nothing is ever simulated.
   */
  demoMode: env("DEMO_MODE", "false") === "true",
  defaultMemberId: env("DEFAULT_MEMBER_ID", ""),
  officialHotline: env("OFFICIAL_HOTLINE", "the 1799 ScamShield helpline"),
  thresholdConnect: num("THRESHOLD_CONNECT", 35),
  thresholdHigh: num("THRESHOLD_HIGH", 70),
  communityAutoReject: num("COMMUNITY_AUTOREJECT", 10),
  /** low = alert on every call, medium = medium+high, high = only high-risk. */
  alertLevel: env("ALERT_LEVEL", "medium") as "low" | "medium" | "high",
  enableLookup: env("ENABLE_LOOKUP", "false") === "true",
  language: env("LANGUAGE", "en-US"),
  supportedLanguages: env("SUPPORTED_LANGUAGES", "en-US")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  ttsProvider: env("TTS_PROVIDER", ""),
  ttsVoice: env("TTS_VOICE", ""),
  turnDetection: env("TURN_DETECTION", "false") === "true",
  maxCallerTurns: num("MAX_CALLER_TURNS", 8),
};

export interface Secrets {
  twilioAccountSid: string;
  twilioAuthToken: string;
  anthropicApiKey: string;
  dashboardToken: string;
}

let secretsPromise: Promise<Secrets> | undefined;

/**
 * Secrets live in SSM Parameter Store (SecureString, free tier) under SSM_PREFIX.
 * They are pushed by the "secrets" stage of the deploy pipeline, never by Terraform,
 * so they never land in Terraform state. Loaded once per Lambda cold start.
 */
export function getSecrets(): Promise<Secrets> {
  if (!secretsPromise) {
    secretsPromise = loadSecrets().catch((err) => {
      secretsPromise = undefined; // retry on next invocation
      throw err;
    });
  }
  return secretsPromise;
}

async function loadSecrets(): Promise<Secrets> {
  // Local/test override.
  if (process.env.TWILIO_AUTH_TOKEN) {
    return {
      twilioAccountSid: process.env.TWILIO_ACCOUNT_SID ?? "",
      twilioAuthToken: process.env.TWILIO_AUTH_TOKEN ?? "",
      anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? "",
      dashboardToken: process.env.DASHBOARD_TOKEN ?? "",
    };
  }
  const ssm = new SSMClient({});
  const values: Record<string, string> = {};
  let next: string | undefined;
  do {
    const res = await ssm.send(
      new GetParametersByPathCommand({
        Path: config.ssmPrefix,
        WithDecryption: true,
        NextToken: next,
      }),
    );
    for (const p of res.Parameters ?? []) {
      if (p.Name && p.Value) values[p.Name.split("/").pop()!] = p.Value;
    }
    next = res.NextToken;
  } while (next);
  return {
    twilioAccountSid: values["twilio_account_sid"] ?? "",
    twilioAuthToken: values["twilio_auth_token"] ?? "",
    anthropicApiKey: values["anthropic_api_key"] ?? "",
    dashboardToken: values["dashboard_token"] ?? "",
  };
}

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== "" && process.env[name] !== undefined ? v : fallback;
}
