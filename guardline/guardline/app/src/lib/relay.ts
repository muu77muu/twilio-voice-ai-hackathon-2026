import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
  GoneException,
} from "@aws-sdk/client-apigatewaymanagementapi";
import { config } from "./config.js";

/** Messages our app sends to ConversationRelay. */
export type OutboundMessage =
  | { type: "text"; token: string; last: boolean; interruptible?: boolean; preemptible?: boolean; lang?: string }
  | { type: "language"; ttsLanguage: string; transcriptionLanguage: string }
  | { type: "end"; handoffData?: string };

export interface RelaySender {
  send(msg: OutboundMessage): Promise<void>;
}

let mgmt: ApiGatewayManagementApiClient | undefined;

export function relaySender(connectionId: string): RelaySender {
  mgmt ??= new ApiGatewayManagementApiClient({ endpoint: config.wsCallbackUrl });
  return {
    async send(msg) {
      try {
        await mgmt!.send(
          new PostToConnectionCommand({ ConnectionId: connectionId, Data: Buffer.from(JSON.stringify(msg)) }),
        );
      } catch (err) {
        if (err instanceof GoneException) return; // caller hung up
        throw err;
      }
    },
  };
}

/**
 * Buffers streamed LLM text and flushes at natural speech boundaries so ConversationRelay
 * can start TTS early without us making an HTTPS call per token.
 */
export class TokenBuffer {
  private buf = "";
  private spoken = "";
  private chain: Promise<void> = Promise.resolve();
  constructor(
    private readonly sender: RelaySender,
    private readonly shouldStop: () => boolean,
  ) {}

  /** Synchronous so it can be called from the stream's onText callback; sends are queued in order. */
  push(delta: string): void {
    if (this.shouldStop()) return;
    this.buf += delta;
    // Flush on sentence/clause ends, or if the buffer is getting long.
    if (/[.!?,;:]\s*$/.test(this.buf) || this.buf.length > 60) this.enqueue(false);
  }

  /** Sends anything buffered (and the last=true marker if requested), then waits for all sends. */
  async finish(last: boolean): Promise<void> {
    this.enqueue(last);
    await this.chain;
  }

  private enqueue(last: boolean): void {
    if (this.shouldStop()) {
      this.buf = "";
      return;
    }
    const token = this.buf;
    this.buf = "";
    if (!token && !last) return;
    this.spoken += token;
    this.chain = this.chain
      .then(() => {
        if (this.shouldStop()) return;
        return this.sender.send({ type: "text", token, last, interruptible: true });
      })
      .catch((err) => console.error("relay send failed", err));
  }

  /** Text handed to TTS so far (best effort; truncated further if the caller interrupts). */
  get text(): string {
    return this.spoken;
  }
}
