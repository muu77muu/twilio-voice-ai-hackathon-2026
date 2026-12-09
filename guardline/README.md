# Guardline: an AI gatekeeper for your parents' phone

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Guardline is an AI **trust intermediary** between vulnerable people and callers whose identity hasn't been established. It answers the phone, works out who the caller claims to be, and **resolves the uncertainty instead of guessing**: it checks claims against an organisation directory, verifies them through the organisation's *official* channel (including phoning the organisation itself), and coordinates a safe next step with the family. The protected person never has to make the security decision themselves.

Built for the **Twilio Voice AI Hackathon** (Track 1: Voice AI Agent) with **Twilio ConversationRelay**, **Claude**, and **AWS serverless**.

> "ScamShield" is Singapore's official government anti-scam suite (app + 1799 helpline). Guardline is an independent project and sends people *to* the official 1799 helpline.

## What it does

| | |
|---|---|
| **No bypass** | The Guardline number *is* the protected public number (ported in, or forward-all); the handset has a private number only Guardline rings. Trusted contacts get a quick identity check, not a free pass: caller ID can be spoofed. |
| **Resolves, doesn't guess** | Claims about banks, government, insurers and telcos can't be connected on the caller's word. Guardline checks a case reference with the organisation, or **phones the organisation's official number** after the call and texts the family the answer. |
| **Evidence, not fake precision** | Four decision states (verified · lower risk, unverified · uncertain · high risk) backed by a visible evidence list, never a "12% risk" number |
| **Deterministic safety layer** | Rule engine (OTP / transfer / remote-access requests, impersonation, threats, secrecy, prompt injection) + sensitive-category policy that Claude can't override, even if it's talked into asking |
| **Connects legit callers** | Bridges the call with a whisper: *"Guardline here. Connecting you with Ahmad from Kopi Express."* |
| **Advisor mode** | The protected person can call in and ask "is this a scam?"; call history needs their PIN (keypad or spoken, checked by code, never seen by the model) |
| **Family in the loop** | Actionable texts only; `DETAILS`/`STATUS` read-only, `TRUST`/`BLOCK`/`PAUSE` need a 6-digit family PIN; 5 wrong PINs in an hour lock entry for an hour and alert the family; per-family dashboard |
| **Measured** | 40-scenario simulated-caller evaluation (legit, scam, ambiguous, adversarial) reporting interception, acceptance, policy bypasses and latency |

Workflows: [`docs/workflows.md`](docs/workflows.md) · Architecture: [`docs/architecture.md`](docs/architecture.md) · Video script + judge guide: [`docs/demo-script.md`](docs/demo-script.md) · Requirements review: [`docs/review.md`](docs/review.md)

## How Twilio powers it

- **Programmable Voice** number → webhook returns `<Connect><ConversationRelay>` TwiML
- **ConversationRelay** handles speech recognition, ElevenLabs TTS, turn-taking, barge-in, DTMF and language switching over a signed WebSocket
- The agent streams Claude's tokens back as `text` messages, handles `interrupt` by cancelling generation and truncating history, and ends with `end` + `handoffData`
- `<Connect action>` routes the handoff: `<Dial>` with a whisper (loop-guarded), take-a-message, or hang up
- **Outbound Voice** (REST `Calls` + `<Gather>`) phones an organisation's official number to verify a claim
- `ForwardedFrom` (when the carrier sends it) maps forward-all setups to the right family; `StirVerstat` (STIR/SHAKEN) is shown as evidence when present
- **Programmable Messaging** for verification results, alerts and guardian commands
- **Request validation** (X-Twilio-Signature) on every webhook and on the WebSocket handshake

## Repo layout

```
app/                 TypeScript Lambdas (esbuild-bundled)
  src/handlers/      voice, relayAction, verifyCall, smsIncoming, dashboard, wsConnect, wsMessage, wsDisconnect
  src/agent/         prompts, tools, risk engine + decision states, turn runner (session.ts), SMS commands
  src/lib/           DynamoDB, verification, routing (loop guard), Twilio, TwiML, LLM client, relay sender
  test/              unit + end-to-end tests (signatures cross-checked against the Twilio SDK)
  eval/              40 simulated-caller scenarios
  scripts/           seed.ts (family, directory, case register), eval.ts (evaluation harness)
infra/
  bootstrap/         stage 0 (once): S3 state bucket + GitHub OIDC deploy role
  foundation/        stage 1: DynamoDB table
  app/               stage 2: IAM, Lambdas, API Gateway WebSocket + HTTP APIs
  modules/lambda/
scripts/             twilio-wire.sh (stage 3), smoke.sh
config/              seed.example.json (copy to seed.json to customise; phone numbers come from secrets)
```

GitHub Actions workflows live at the **repository root** in `.github/workflows/` (ci, deploy (multi-stage), destroy (reverse multi-stage), eval, _terraform (reusable)), because GitHub only reads workflows from there. Their paths point into `guardline/`.

## Setup

### 1. Accounts
- **Twilio**: buy a voice + SMS capable number (a US number is easiest for judges to call). Upgrade from trial before submitting.
- **Anthropic API key** (or set `LLM_PROVIDER=bedrock` and use Claude on Amazon Bedrock with IAM, no key needed).
- **AWS account** + local AWS credentials for the one-time bootstrap.

### 2. Bootstrap (once, locally)
```bash
cd infra/bootstrap
terraform init
terraform apply -var github_repo=<owner>/<repo>
# set create_oidc_provider=false if the account already has GitHub's OIDC provider
```
Keep `infra/bootstrap/terraform.tfstate` safe (it's git-ignored).

### 3. GitHub configuration
Create environment **`dev`** (and `prod` if you want) under *Settings → Environments*, then add:

| Type | Name | Value |
|---|---|---|
| Variable | `AWS_REGION` | e.g. `us-east-1` (bootstrap output) |
| Variable | `AWS_DEPLOY_ROLE_ARN` | bootstrap output |
| Variable | `TF_STATE_BUCKET` | bootstrap output |
| Variable | `TWILIO_PHONE_NUMBER` | `+1…` (the Guardline number) |
| Secret | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Twilio console |
| Secret | `ANTHROPIC_API_KEY` | unless using Bedrock |
| Secret | `DASHBOARD_TOKEN` | this family's dashboard token, any long random string (`openssl rand -hex 16`); stored hashed |
| Secret | `GUARDIAN_PHONES` | comma-separated E.164 numbers that get alerts |
| Secret | `PIN_PEPPER` | long random string (`openssl rand -hex 32`), stored in SSM, never in the database. Mixed into every PIN hash so a database leak alone can't be brute-forced. Changing it requires a full deploy (the seed stage re-hashes the PINs) |
| Secret | `GUARDIAN_PIN` | 6-digit family PIN for `TRUST`/`BLOCK`/`REMOVE`/`PAUSE`/`RESUME`. Both PINs are stored as salted scrypt hashes; the seed stage (run on every deploy) rewrites any older SHA-256 hashes |
| Secret | `MEMBER_PIN` | 4–8 digit PIN the member types on the keypad (then `#`) or says before advisor mode reads out call history. Checked by code and redacted, so it never reaches Claude, the transcript or the dashboard |
| Secret | `MEMBER_PHONE` | the member's **private** ring-through number (only Guardline dials it). Leave empty for the judge demo (with `DEMO_MODE=true`) so "connect" is simulated. With demo mode off and no number, callers can only leave a message |
| Secret | `MEMBER_CALLER_IDS` | optional: numbers the member calls from (recognised for advisor mode), comma-separated |
| Secret | `MEMBER_PUBLIC_NUMBERS` | optional: old public numbers that forward all calls to Guardline |
| Secret | `HARBOUR_BANK_VERIFY_PHONE` | optional: a teammate's phone acting as the fictional bank's official line, so the verification callback really rings. Empty = simulated desk in demo mode; otherwise the claim is reported as unconfirmed |

Optional variables: `LLM_PROVIDER`, `LLM_MODEL` (default `claude-haiku-5-5`; on Bedrock use a Bedrock model / inference-profile ID), `DEMO_MODE`, `DEFAULT_MEMBER_ID`, `ALERT_LEVEL`, `SUPPORTED_LANGUAGES` (e.g. `en-US,zh-CN`), `TTS_PROVIDER`, `TTS_VOICE`, `TURN_DETECTION`, `ENABLE_LOOKUP`, `DYNAMODB_BILLING_MODE`, `RATE_LIMITS`, `MAX_CALLER_TURNS` (default 8), `MAX_ADVISOR_TURNS` (default 20), `TF_VERSION`, `PROJECT`.

**Turn limits are enforced in code.** Past the limit the model isn't called again: a fixed closing line plays (it can't be talked over) and the call ends as a message, a block or a pending verification, depending on its state.

**Abuse and cost limits** (defaults; override any subset with the variable `RATE_LIMITS`, a JSON object such as `{"callsPerCallerHour":10}`):

| Limit | Default | When exceeded |
|---|---|---|
| `callsPerCallerHour` | 6 per caller per family | Call rejected unanswered (`<Reject>`, not billed); family told once |
| `strangerSmsRepliesPerDay` | 1 per unknown number | No further auto-replies |
| `smsPerFamilyHour` | 30 texts | One "texts paused" notice, then texts are dropped (dashboard still updates) |
| `alertsPerCallerHour` | 1 per caller | Repeat alerts about the same number suppressed (withheld numbers exempt) |
| `verifyCallsPerOrgDay` / `PerFamilyDay` / `PerCallerDay` | 20 / 10 / 2 | No outbound call; the claim is reported as unconfirmed with the official contact details |
| `advisorNotifiesPerCall` | 2 | `notify_guardians` refused for the rest of the call |

Limits fail open: if the counter store is unavailable, calls still go through.

**`DEMO_MODE` is off by default.** Set the variable `DEMO_MODE=true` **only for the judge demo**. It turns on three things: pressing `*` switches any caller into advisor mode; "connect" is simulated when `MEMBER_PHONE` is empty; and the fictional organisations (`sim:` numbers, synthetic case references such as `HB-4471`) are answered by a simulated desk. With it off, nothing is simulated: Guardline never claims a connection or a verification result that didn't really happen. It takes a message, or gives the member the organisation's official contact details.

### 4. Deploy
Push to `main`, or run **Actions → deploy**:

```
build ─▶ foundation ─▶ secrets ─▶ app ─┬─▶ twilio ─┐
                                       └─▶ seed ───┴─▶ smoke
```

### Evaluate
**Actions → eval** (or `cd app && ANTHROPIC_API_KEY=... npm run eval`) runs the 40 simulated-caller scenarios and uploads `report.md`.
`stages` lets you run a single stage (e.g. just `app` after a code change, or just `seed`); `plan_only` runs Terraform plans without applying.

### 5. Destroy
**Actions → destroy** runs in reverse: `twilio (unwire) → app → secrets → foundation`.
- `scope=app`: removes compute/APIs only (keeps call history and secrets; redeploy any time)
- `scope=app+secrets`: also deletes the SSM parameters
- `scope=everything`: also deletes the DynamoDB table

The Twilio number is never released, and the bootstrap stage is never destroyed by CI.

## Local development
```bash
cd app
npm ci
npm run typecheck && npm test && npm run build
npm run eval -- --dry-run      # harness plumbing check, no API calls
```

## Cost
Idle cost is close to zero: Lambda and DynamoDB (provisioned 10/10) fit inside the AWS always-free *allowances* (free up to monthly limits, not unlimited), and SSM standard parameters are free. API Gateway costs fractions of a cent at demo volume (covered by new-account credits). Per-call cost is dominated by telecoms and AI, not hosting: ConversationRelay is US$0.07/min plus voice minutes, outbound verification calls and SMS, plus Claude tokens.

## License
[MIT](LICENSE)
