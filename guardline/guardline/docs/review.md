# Review: build vs. the Scam Shield idea and the hackathon requirements

Status legend: ✅ done · 🟡 partly / needs a live check · ⬜ not done (future)

## 1. Hackathon submission requirements

| # | Requirement | Status | Where / what's left |
|---|---|---|---|
| 1 | Working voice agent using ConversationRelay / Agent Connect / Media Streams / SIP | 🟡 | Built on **ConversationRelay** (`voice.ts` TwiML, `wsMessage.ts` protocol). Verified with 25 automated tests incl. end-to-end call simulations with faked Twilio/AWS/Claude. **Not yet run against live Twilio**: deploy and make real calls (checklist in §4). |
| 2 | Text description (what, who, how Twilio) | ✅ | Draft in §5 below |
| 3 | Public repo with open-source license visible at top | ✅ | `LICENSE` (MIT) at repo root + badge in README. Make the GitHub repo public before submitting. |
| 4 | Demo video < 3 min, public on YouTube, live call in first 10–15 s | 🟡 | Scene-by-scene script in `docs/demo-script.md` opens on a live scam call. Needs recording. |
| 5 | Phone number for judges (or hosted trigger) | 🟡 | The `TWILIO_PHONE_NUMBER`. Leave `MEMBER_PHONE` empty so "connect" is simulated, give judges the dashboard URL + token, **upgrade the Twilio account** so callers don't hit the trial message. Judge guide in `docs/demo-script.md`. |
| 6 | (Optional) architecture write-up | ✅ | `docs/architecture.md` (diagram, turn handling, services, stages, security, limitations) |

## 2. Judging criteria

| Criterion | How Guardline addresses it | Risks / improvements |
|---|---|---|
| **Technological implementation** | ConversationRelay over a signed WebSocket; token streaming with clause-level flushing; real barge-in handling (cancel in-flight generation + truncate history to what was heard); server-enforced tool policy; rules + LLM risk engine; DynamoDB-backed turn state for a fully serverless socket | Lambda **cold starts** add latency to the first turn after idle. Make one warm-up call before judging/recording, or add a scheduled ping. API Gateway WebSocket integrations time out at 29 s; turns are designed to finish well under that. |
| **Design** | Natural greeting that says it's an AI assistant; one question at a time; short spoken sentences; neutral (non-accusing) close for scammers; whisper on connect; graceful fallbacks for LLM errors, relay failure, member not answering | No silence timeout. Choose a warm `TTS_VOICE` and test with real callers; consider `TURN_DETECTION=true` after testing. |
| **Potential impact** | Specific audience (elderly + their families), concrete harm (phone scams), measurable outcome (blocked calls, alerts), points users to the official 1799 helpline | Show the guardian SMS + dashboard in the video. That's where the impact lands. |
| **Innovation** | Gatekeeper, not a support bot; **verified AI-caller check** (agent-to-agent identity); community scam intelligence across families; advisor mode for the protected person; family SMS controls | Mention the path to signed agent credentials (Twilio Agent Identity) in the description |
| **Presentation** | Script front-loads a live call, then legit / AI-agent / advisor / family-control scenes, then architecture | Keep it under 2:50, captions for agent lines |

## 3. Against the Scam Shield idea (as planned earlier)

| Planned element | Status | Notes |
|---|---|---|
| Unknown calls forwarded to the agent | ✅ | Works with carrier call forwarding (busy / no-answer / unknown) or by publishing the Guardline number. Routing keys off the dialled Guardline number. |
| Screen caller: identity, organisation, purpose, callback | ✅ | `screeningSystemPrompt` + `record_risk_assessment` |
| Score risk | ✅ | `risk.ts` (rules + priors + LLM), unit-tested incl. false-positive checks |
| Put legit callers through | ✅ | `<Dial>` with whisper; refused by policy above the threshold |
| Family text summary | ✅ | Guardian alerts by risk level; member gets message / safety texts |
| Family dashboard | ✅ | `/dashboard` live view with transcripts |
| Dialects / languages | 🟡 | `switch_language` tool + `SUPPORTED_LANGUAGES`; needs testing with Twilio's supported language list (Mandarin first; Hokkien/Cantonese support uncertain) |
| SMS / WhatsApp screening | ⬜ | Future |
| Live coaching when a scam gets through | ⬜ | Future (would need the agent on a live bridged call) |
| Shared scam database (network effect) | ✅ | `REPORT#<number>` counters raise risk; auto-reject above threshold |
| Verify AI callers | ✅ | Registry + code (stand-in for signed credentials) |
| Advisor mode ("is this a scam?") | ✅ | Member calls own line, or `*` in demo mode |

## 4. First live deployment checklist

These can't be verified without real accounts. Check them on the first deploy:

1. **Call the number**: greeting plays, the agent responds within ~1–2 s after the first (warm) turn.
2. **Interrupt** mid-sentence: playback stops, the next reply responds to your interruption. (The code stops sending tokens on interrupt; confirm ConversationRelay doesn't speak already-queued tokens.)
3. **Closing line before `end`**: confirm the goodbye isn't clipped; tune `estimateSpeechMs` in `session.ts` if needed.
4. **Connect path** with a real `MEMBER_PHONE` once (whisper plays, bridge works), then clear it for judging.
5. **SMS delivery** to guardian numbers. Sending from a US number to Singapore numbers works internationally, but deliverability and sender ID vary. Texting **US** numbers from a US long code needs A2P 10DLC registration.
6. **`twilio-wire.sh`**: confirm the number's Voice/SMS URLs updated in the Twilio console.
7. **Model ID**: `claude-haiku-5-5` on the Anthropic API; for Bedrock set `LLM_MODEL` to the Bedrock model / inference-profile ID.
8. **Destroy → redeploy** once (`scope=app`) to prove the pipeline round-trips before the submission deadline.

## 5. Submission description (draft)

**Guardline: an AI gatekeeper for your parents' phone.**
Phone scams hit older people hardest: a caller claiming to be police, a bank or a grandchild in trouble pushes them to transfer money or read out a one-time code. Guardline answers unknown calls on their behalf. It's a real-time voice agent that greets the caller, asks who they are, where they're from and why they're calling, and scores scam risk turn by turn using a rule engine, Claude's own assessment, caller-ID signals and reports from other Guardline families. Legitimate callers (the clinic, the delivery driver) are put straight through with a spoken summary. Scammers get a polite, neutral goodbye and learn nothing. The family gets a text and can reply `BLOCK` or `TRUST`. Automated callers must prove who they are with a verified-agent code, a first step toward agent-to-agent identity. The protected person can also call Guardline themselves and ask "is this a scam?"

**Who it's for:** older adults and their families. We designed it around Singapore, where it points people to the official 1799 ScamShield helpline, but it works anywhere.

**How it uses Twilio:** a Programmable Voice number returns `<Connect><ConversationRelay>` TwiML. ConversationRelay handles speech recognition, ElevenLabs voices, turn-taking and barge-in over a signature-validated WebSocket to API Gateway + Lambda, where Claude's tokens stream back as speech. Interruptions cancel generation and trim the transcript to what was actually heard. When the agent decides, it ends the session with `handoffData`, and the `<Connect action>` handler bridges the call with `<Dial>` + whisper, takes a message, or hangs up. Programmable Messaging delivers family alerts and SMS commands. Everything is deployed with Terraform in stages through GitHub Actions.
