# Guardline: Architecture

## How a call flows

```mermaid
flowchart LR
    subgraph Caller side
      C[Caller's phone]
    end
    subgraph Twilio
      N[Guardline number<br/>Programmable Voice]
      CR[ConversationRelay<br/>STT · TTS · turn-taking · barge-in]
      SMS[Programmable Messaging]
    end
    subgraph AWS
      HTTP[API Gateway HTTP API]
      WS[API Gateway WebSocket API]
      LV[voice λ]
      LA[relayAction λ]
      LS[smsIncoming λ]
      LD[dashboard λ]
      LC[wsConnect λ]
      LM[wsMessage λ<br/>agent turn runner]
      LX[wsDisconnect λ]
      DDB[(DynamoDB<br/>single table)]
      SSM[(SSM Parameter Store<br/>secrets)]
    end
    LLM[Claude<br/>Anthropic API or Bedrock]
    G[Guardian phones]
    M[Member's phone]

    C -->|calls| N -->|webhook| HTTP --> LV
    LV -->|TwiML: Connect / ConversationRelay| N
    N --> CR -->|wss + X-Twilio-Signature| WS
    WS --> LC & LM & LX
    LM -->|stream tokens| WS --> CR
    LM <-->|messages.stream + tools| LLM
    CR -->|session end: HandoffData| HTTP --> LA
    LA -->|Dial + whisper| M
    LA & LX -->|finalize| SMS --> G
    G -->|TRUST / BLOCK / PAUSE| SMS -->|webhook| HTTP --> LS
    G -->|browser| HTTP --> LD
    LV & LA & LS & LD & LC & LM & LX <--> DDB
    LV & LM & LA & LS & LD & LC -.-> SSM
```

### Real-time turn handling (the hard part)

API Gateway invokes `wsMessage` once per ConversationRelay message, concurrently. There's no long-lived process holding the call, so per-call state lives in DynamoDB:

1. **`prompt` (last=true)**: `runTurn` claims the turn (`activeTurnId`), stores the caller's words, rescores risk with the rule engine, then streams Claude's reply. Text is buffered to clause boundaries and sent as `{type:"text", token, last}` via `PostToConnection`, so speech starts after the first clause instead of the whole reply.
2. **Tools**: Claude calls `record_risk_assessment` silently after speaking. Terminal tools (`connect_to_member`, `take_message`, `end_call`) end the session with `{type:"end", handoffData}` after the closing line has had time to play.
3. **Safety policy is server-side**: `connect_to_member` is refused when combined risk ≥ the connect threshold or any critical rule fired (OTP request, money transfer, remote-access app). The model gets the refusal as a tool error and offers to take a message instead.
4. **`interrupt`**: writes `interruptedTurnId` + `utteranceUntilInterrupt`. The in-flight turn polls the call record every 300 ms and aborts the Claude stream. The transcript keeps only what the caller actually heard, so the model never "remembers" saying things that were cut off.
5. **`setup`**: binds the connection to the call. Only connections whose `$connect` handshake passed X-Twilio-Signature validation (signed over the exact `wss://` URL) can bind.

### Risk scoring = rules + LLM + priors

| Source | Examples | Notes |
|---|---|---|
| Pre-call priors | withheld ID, overseas number, VoIP line type (optional Lookup), community reports | up to 60 points |
| Rule engine | authority / bank impersonation, threats, secrecy, prize, parcel, family emergency; **critical**: OTP/PIN request, money transfer / gift cards / crypto, remote-access apps | critical sets a floor of 80 |
| LLM | `record_risk_assessment.risk_score` + red flags | blended with rules; can raise, can't override critical rules downward |
| Verified AI agent | registry match via `verify_ai_agent` | caps score at 20 unless critical |

Bands: `< 35` low (may connect) · `35–69` medium (take a message) · `≥ 70` high (close + alert). All configurable.

## Services and why

### Twilio
| Service | Use | Cost notes |
|---|---|---|
| Programmable Voice: phone number | The Guardline line judges dial | Monthly number fee |
| **ConversationRelay** | STT, TTS (ElevenLabs default), turn-taking, interruption, DTMF, language switching | Per-minute |
| Programmable Messaging | Guardian alerts, member messages, SMS commands | Per message. US long codes need A2P 10DLC registration to text US numbers |
| `<Dial>` + whisper | Bridging legit callers to the member with a spoken summary | Per-minute |
| Lookup v2 Line Type Intelligence | Optional VoIP signal (`ENABLE_LOOKUP`) | Per lookup, off by default |
| Request validation | X-Twilio-Signature on every webhook + the WebSocket handshake | Free |

Twilio isn't free, but trial credit covers development. Upgrade the account before submission so judges can call without the trial message and so SMS reaches unverified numbers.

### AWS (picked for the free tier)
| Service | Use | Free-tier fit |
|---|---|---|
| Lambda (Node 22, arm64) | All handlers | Always free: 1M requests + 400k GB-s / month |
| DynamoDB (single table, PROVISIONED 10/10) | Members, contacts, calls, transcripts, community reports, agent registry | Always free: 25 GB + 25 RCU/WCU |
| API Gateway WebSocket + HTTP APIs | ConversationRelay socket, Twilio webhooks, dashboard | Not always-free on new accounts (covered by sign-up credits); a few cents at demo volume |
| SSM Parameter Store (standard, SecureString) | Twilio token, Anthropic key, dashboard token | Free (standard tier) |
| S3 | Terraform state (native locking, no lock table) | Pennies |
| IAM OIDC | GitHub Actions deploys with no long-lived AWS keys | Free |

Why not ECS/EC2? An always-on WebSocket server needs TLS, which means a load balancer or domain plus certificate, and it costs money while idle. API Gateway WebSocket + Lambda costs nothing when nobody is calling and gives a `wss://` endpoint out of the box. The trade-off is the DynamoDB-backed turn state described above.

Region: `us-east-1` by default, close to Twilio's default US1 processing region and the Anthropic API, which minimises round-trip latency per turn. Change `AWS_REGION` if you route Twilio through another region.

## Terraform stages

| Stage | Folder | State | Contents | Lifecycle |
|---|---|---|---|---|
| 0 bootstrap | `infra/bootstrap` | local | S3 state bucket, GitHub OIDC provider, deploy role | once, by hand |
| 1 foundation | `infra/foundation` | S3 `guardline/<env>/foundation.tfstate` | DynamoDB table | rarely changes; destroy only with scope=everything |
| 2 app | `infra/app` | S3 `guardline/<env>/app.tfstate` | IAM role, 7 Lambdas, WebSocket + HTTP APIs | every deploy |
| 3 twilio | `scripts/twilio-wire.sh` | n/a | points the existing number at the webhooks | every deploy / unwired on destroy |

The Twilio number is deliberately not a Terraform resource: destroying it would release the number you gave the judges.

## Security notes
- Every Twilio webhook and the WebSocket handshake are signature-validated; the WebSocket `setup` can only bind to a verified connection.
- Secrets never touch Terraform state or the repo (GitHub secrets → SSM SecureString).
- Dashboard is read-only, token-protected, and masks phone numbers.
- The agent never discloses member details and cannot be talked into connecting a high-risk caller (server-enforced).
- Phone numbers for the demo family come from GitHub secrets, not `config/`.

## Known limitations / next steps
- No silence timeout: ConversationRelay doesn't emit idle events and there's no long-lived process to time one; a caller who goes quiet stays on until they hang up.
- `end` is sent after an estimated speech duration; very long closing lines could be clipped.
- One shared execution role for all functions (fine for a hackathon; split per function for production).
- Verified-agent codes are a stand-in for signed, scoped agent credentials (e.g. Twilio Agent Identity / OAuth 2.1 tokens).
- Self-serve onboarding (SMS `JOIN`), weekly digests, multi-language screening tuned for Singlish / dialects.
