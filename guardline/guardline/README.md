# Guardline: an AI gatekeeper for your parents' phone

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Guardline is a real-time voice agent that **answers unknown calls for people who are vulnerable to phone scams**. It screens each caller the way a sharp, polite receptionist would. Legitimate callers get through with a spoken summary. Scammers get shut out without learning anything. The family gets a text explaining what happened.

Built for the **Twilio Voice AI Hackathon** (Track 1: Voice AI Agent) with **Twilio ConversationRelay**, **Claude**, and **AWS serverless**.

> Guardline is an independent project and sends people *to* the official 1799 helpline ("ScamShield", Singapore's official government anti-scam suite)

## What it does

| | |
|---|---|
| **Screens unknown callers** | Asks who's calling, from where, why, and for a callback number, one natural question at a time, interruptible at any moment |
| **Scores scam risk live** | Rule engine (OTP / transfer / remote-access requests, authority impersonation, threats, secrecy…) + Claude's own assessment + caller-ID priors + community reports |
| **Can't be talked into it** | The server refuses to connect high-risk callers even if the model asks to; the agent never reveals anything about the person it protects |
| **Connects legit callers** | Bridges the call with a whisper: *"Guardline here. Connecting you with Nurse Amy from Dr Lee's clinic."* |
| **Verifies AI callers** | Automated agents prove identity with an organisation + code from a verified-agent registry (a stand-in for signed agent credentials) |
| **Advisor mode** | The protected person can call Guardline and ask "is this a scam?", get calm advice, and have their family alerted |
| **Family in the loop** | SMS alerts; reply `TRUST`, `BLOCK`, `DETAILS`, `PAUSE`, `RESUME`, `STATUS`; live dashboard |
| **Community intelligence** | Numbers blocked as scams in one family raise the risk for every family |

Workflows: [`docs/workflows.md`](docs/workflows.md) · Architecture: [`docs/architecture.md`](docs/architecture.md) · Video script + judge guide: [`docs/demo-script.md`](docs/demo-script.md) · Requirements review: [`docs/review.md`](docs/review.md)

## How Twilio powers it

- **Programmable Voice** number → webhook returns `<Connect><ConversationRelay>` TwiML
- **ConversationRelay** handles speech recognition, ElevenLabs TTS, turn-taking, barge-in, DTMF and language switching over a signed WebSocket
- The agent streams Claude's tokens back as `text` messages, handles `interrupt` by cancelling generation and truncating history, and ends with `end` + `handoffData`
- `<Connect action>` routes the handoff: `<Dial>` with a whisper, take-a-message, or hang up
- **Programmable Messaging** for alerts and guardian commands
- **Request validation** (X-Twilio-Signature) on every webhook and on the WebSocket handshake

## Repo layout

```
app/                 TypeScript Lambdas (esbuild-bundled)
  src/handlers/      voice, relayAction, smsIncoming, dashboard, wsConnect, wsMessage, wsDisconnect
  src/agent/         prompts, tools, risk engine, turn runner (session.ts), SMS commands
  src/lib/           DynamoDB, Twilio (signatures/SMS), TwiML, LLM client, relay sender
  test/              node:test unit tests (signatures cross-checked against the Twilio SDK)
  scripts/seed.ts    seeds the demo family + verified-agent registry
infra/
  bootstrap/         stage 0 (once): S3 state bucket + GitHub OIDC deploy role
  foundation/        stage 1: DynamoDB table
  app/               stage 2: IAM, Lambdas, API Gateway WebSocket + HTTP APIs
  modules/lambda/
scripts/             twilio-wire.sh (stage 3), smoke.sh
.github/workflows/   ci, deploy (multi-stage), destroy (reverse multi-stage), _terraform (reusable)
config/              seed.example.json (copy to seed.json to customise; phone numbers come from secrets)
```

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
| Secret | `DASHBOARD_TOKEN` | any long random string (`openssl rand -hex 16`) |
| Secret | `GUARDIAN_PHONES` | comma-separated E.164 numbers that get alerts |
| Secret | `MEMBER_PHONE` | the protected person's phone. **Leave empty for the judge demo** so "connect" is simulated instead of ringing a real person |

Optional variables: `LLM_PROVIDER`, `LLM_MODEL` (default `claude-haiku-5-5`), `DEMO_MODE`, `ALERT_LEVEL`, `SUPPORTED_LANGUAGES` (e.g. `en-US,zh-CN`), `TTS_PROVIDER`, `TTS_VOICE`, `TURN_DETECTION`, `ENABLE_LOOKUP`, `DYNAMODB_BILLING_MODE`, `TF_VERSION`, `PROJECT`.

### 4. Deploy
Push to `main`, or run **Actions → deploy**:

```
build ─▶ foundation ─▶ secrets ─▶ app ─┬─▶ twilio ─┐
                                       └─▶ seed ───┴─▶ smoke
```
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
```

## Cost
Idle cost is close to zero: Lambda and DynamoDB (provisioned 10/10) sit inside the AWS always-free tier, and SSM standard parameters are free. API Gateway costs fractions of a cent at demo volume (covered by new-account credits). Twilio charges for the number, ConversationRelay minutes and SMS, and Claude usage is pay-per-token. A fast Haiku-class model keeps both latency and cost down.

## License
[MIT](LICENSE)
