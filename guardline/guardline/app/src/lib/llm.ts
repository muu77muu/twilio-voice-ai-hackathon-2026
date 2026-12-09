import Anthropic from "@anthropic-ai/sdk";
import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import { config, getSecrets } from "./config.js";

export type ContentBlock = Anthropic.Messages.ContentBlock;
export type MessageParam = Anthropic.Messages.MessageParam;
export type Tool = Anthropic.Messages.Tool;

export interface LlmRequest {
  /** Static instructions (cacheable across turns). */
  system: string;
  /** Per-turn dynamic context appended after the static block. */
  context?: string;
  messages: MessageParam[];
  tools: Tool[];
  maxTokens?: number;
}

export interface LlmResult {
  content: ContentBlock[];
  stopReason: string | null;
}

/** Streams a Claude response. onText receives text deltas as they arrive. */
export interface LlmClient {
  stream(req: LlmRequest, onText: (delta: string) => void, signal: AbortSignal): Promise<LlmResult>;
}

let client: Anthropic | AnthropicBedrock | undefined;

async function getClient(): Promise<Anthropic | AnthropicBedrock> {
  if (client) return client;
  if (config.llmProvider === "bedrock") {
    // Uses the Lambda execution role (IAM) — no API key needed.
    client = new AnthropicBedrock({ awsRegion: config.awsRegion });
  } else {
    const { anthropicApiKey } = await getSecrets();
    client = new Anthropic({ apiKey: anthropicApiKey, maxRetries: 1, timeout: 20_000 });
  }
  return client;
}

export const claude: LlmClient = {
  async stream(req, onText, signal) {
    const c = await getClient();
    const stream = c.messages.stream(
      {
        model: config.llmModel,
        max_tokens: req.maxTokens ?? 300,
        // Static instructions + tools are cached across turns (when long enough to qualify);
        // the per-turn context block comes after the cache breakpoint.
        system: [
          { type: "text", text: req.system, cache_control: { type: "ephemeral" } },
          ...(req.context ? [{ type: "text" as const, text: req.context }] : []),
        ],
        messages: req.messages,
        tools: req.tools,
      },
      { signal },
    );
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        onText(event.delta.text);
      }
    }
    const final = await stream.finalMessage();
    return { content: final.content, stopReason: final.stop_reason };
  },
};
