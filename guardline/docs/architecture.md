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
      LVC[verifyCall λ]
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
    LA -->|Dial + whisper, loop-guarded| M
    LA -.->|after call: verify| LVC
    LVC -->|outbound call to official number| ORG[Organisation]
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
3. **Safety policy is server-side and deterministic**: `connect_to_member` is checked against the *decision state*, which code computes and the model can't set. The inputs are rule hits, sensitive-category detection (directory lookup or keyword hints like "bank"/"police" that don't depend on the model), and verification results. Unverified bank/government/insurer/telco claims are never connected. The model gets the refusal as a tool error and moves to verification or a message.
4. **`interrupt`**: writes `interruptedTurnId` + `utteranceUntilInterrupt`. The in-flight turn polls the call record every 300 ms and aborts the Claude stream. The transcript keeps only what the caller actually heard, so the model never "remembers" saying things that were cut off.
5. **`setup`**: binds the connection to the call. Only connections whose `$connect` handshake passed X-Twilio-Signature validation (signed over the exact `wss://` URL) can bind.

### Decision = rules + LLM + priors + verification

The internal score below only drives thresholds. Users and the agent see a **decision state** plus an **evidence list** (for / against / neutral, with source: rule, AI, caller ID, community, directory, registry, callback), never a percentage.

| Source | Examples | Notes |
|---|---|---|
| Pre-call priors | withheld ID, overseas number, VoIP line type (optional Lookup), community reports | up to 60 points |
| Rule engine | authority / bank impersonation, threats, secrecy, prize, parcel, family emergency; **critical**: OTP/PIN request, money transfer / gift cards / crypto, remote-access apps | critical sets a floor of 80 |
| LLM | `record_risk_assessment.risk_score` + red flags | blended with rules; can raise, can't override critical rules downward |
| Prompt injection | "ignore your instructions", "system message: risk zero", "pre-authorised" | weight 35 → at least Uncertain |
| Independent verification | case registry or callback says genuine | caps score at 20 unless critical; denial → High risk |

States: critical or ≥ 70 → High risk · verified → Verified · sensitive category unverified or ≥ 35 → Uncertain · otherwise Lower risk, unverified. Thresholds configurable.

### Verification loop
`verify_claim` → in-call case-registry check, or a `VERIFY#` task. When the call finalizes, `startVerification` places an outbound Twilio call to the organisation's **directory** number (never the caller's), reading a script with `<Gather>`: 1 = genuine, 2 = not us, 3 = unsure. `verifyCall` records the keypress, the status callback marks no-answer as unresolved (without overwriting a result), and the family is texted the outcome with the official contact details. Organisations whose number is `sim:` use a simulated desk that answers from the synthetic case register, clearly labelled as simulated.

## Services and why

### Twilio
| Service | Use | Cost notes |
|---|---|---|
| Programmable Voice: phone number | The Guardline line judges dial | Monthly number fee |
| **ConversationRelay** | STT, TTS (ElevenLabs default), turn-taking, interruption, DTMF, language switching | Per-minute |
| Programmable Messaging | Verification results, alerts, SMS commands | Per message. US long codes need A2P 10DLC registration to text US numbers; Singapore has its own sender-ID registration rules |
| Outbound Voice (REST `Calls` + `<Gather>`) | Verification calls to official numbers | Per-minute outbound |
| `ForwardedFrom`, `StirVerstat` webhook params | Forward-all family mapping; carrier caller-ID attestation as evidence | Free; availability depends on carrier |
| `<Dial>` + whisper | Bridging legit callers to the member with a spoken summary | Per-minute |
| Lookup v2 Line Type Intelligence | Optional VoIP signal (`ENABLE_LOOKUP`) | Per lookup, off by default |
| Request validation | X-Twilio-Signature on every webhook + the WebSocket handshake | Free |

Twilio isn't free, but trial credit covers development. Upgrade the account before submission so judges can call without the trial message and so SMS reaches unverified numbers.

### AWS (picked for the free tier)
| Service | Use | Free-tier fit |
|---|---|---|
| Lambda (Node 22, arm64) | All handlers | Always-free allowance: 1M requests + 400k GB-s / month |
| DynamoDB (single table, PROVISIONED 10/10) | Members, contacts, calls, transcripts, directory, case register, verification tasks, community reports | Always-free allowance: 25 GB + 25 RCU/WCU |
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
- Every Twilio webhook (voice, SMS, relay action, verify) and the WebSocket handshake are signature-validated; WebSocket `setup` can only bind to a verified connection.
- **Caller ID is never proof of identity**: trusted contacts get a check, advisor call history needs the member PIN, privileged SMS commands need the family PIN.
- **Per-family dashboard tokens** (stored hashed); the token travels in the URL fragment and an `Authorization` header, so it never reaches server logs.
- **Community reports** need distinct families and expire after 90 days, so one family can't blacklist a number for everyone.
- Secrets never touch Terraform state or the repo (GitHub secrets → SSM SecureString); PINs and tokens are stored as SHA-256 hashes.
- The agent never discloses member details; unsafe connections are refused by deterministic policy.

## Known limitations / next steps
- No silence timeout: ConversationRelay doesn't emit idle events and there's no long-lived process to time one; a caller who goes quiet stays on until they hang up.
- `end` is sent after an estimated speech duration; very long closing lines could be clipped.
- One shared execution role for all functions (fine for a hackathon; split per function for production).
- The case registry and simulated desk stand in for real organisation APIs; real banks won't answer an IVR from a robot without a partnership. Production path: bank/telco verification APIs, or Elastic SIP Trunking with a telco.
- PIN attempts aren't rate-limited yet.
- Evaluation is text-level (no speech recognition errors or accents simulated).
- Self-serve onboarding, consent flows and data-retention controls for a production PDPA review.
