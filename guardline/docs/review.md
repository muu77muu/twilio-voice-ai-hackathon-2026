# Review: build vs. the critical assessment and the hackathon requirements

Status legend: ✅ done · 🟡 partly / needs a live check · ⬜ not done (future)

## 1. Critical assessment: what changed

| Assessment point | Status | What the code does now |
|---|---|---|
| **Entry-point loophole** (member can answer before Guardline) | ✅ | Protected configuration: Guardline number = public number (ported or forward-all, `ForwardedFrom` mapped); handset has a private ring-through number; **loop guard** on every `<Dial>` and verification call; seed refuses a ring-through number that forwards back |
| Trusted numbers treated as identity | ✅ | No bypass. Caller-ID matches get a quick identity check; evidence says "caller ID can be spoofed"; STIR/SHAKEN shown when present |
| Move from detection to resolution | ✅ | `lookup_organisation` + `verify_claim`: in-call case-registry check, or a post-call **outbound verification call to the official number** (IVR 1/2/3), or member-callback with official details; results tracked and texted |
| Risk scores give false confidence | ✅ | Four decision states + evidence list everywhere (agent, SMS, dashboard); no percentages shown |
| Guardrail depends on the AI's judgement | ✅ | Decision state computed by code. Sensitive categories are detected by keyword hints and the directory, not just the model. A regression test covers the "bank named only by the model" gap the new e2e test found. Prompt-injection rule. |
| AI-caller verification codes are weak | ✅ removed | Feature dropped; roadmap note: signed agent credentials |
| Token-protected dashboard leaks | ✅ | Per-family hashed tokens; token in URL fragment + `Authorization` header |
| SMS admin needs stronger auth | ✅ | 6-digit family PIN for privileged commands; read-only commands open to registered guardians |
| Shared reporting abuse | ✅ | Distinct-family counting, 90-day expiry |
| Alert fatigue | ✅ | Verification result is the single actionable text; medium alert level skips clearly-fine calls |
| Measure effectiveness | 🟡 | 40-scenario harness + `eval` workflow built and dry-run tested; **needs a live run with your API key** to produce real numbers |
| Privacy / autonomy | 🟡 | AI disclosure in greeting, PINs, masking, 30-day TTL, per-family isolation. Still needed: explicit member consent flow, family permission scopes, PDPA review |
| Scope too broad | ✅ | Demo restructured around four scenarios; infra stays but isn't demoed |
| Singapore deployment realities | 🟡 | Documented (local numbers, sender-ID rules, porting limits); demo runs on a US number |

## 2. Hackathon submission requirements

| # | Requirement | Status | Notes |
|---|---|---|---|
| 1 | Working voice agent (ConversationRelay) | 🟡 | 37 automated tests incl. end-to-end flows with faked Twilio/AWS/Claude. **Not yet run against live Twilio** |
| 2 | Text description | ✅ | §4 below |
| 3 | Public repo with OSS license at top | ✅ | MIT + badge; make the repo public |
| 4 | Demo video < 3 min | 🟡 | Script in `demo-script.md`, opens on the ambiguous bank call |
| 5 | Number for judges | 🟡 | Upgrade Twilio account; leave `MEMBER_PHONE` empty; share dashboard link + demo PIN |
| 6 | Architecture write-up | ✅ | `architecture.md` |

## 3. First live deployment checklist

1. Warm call, greeting plays, reply latency ~1–2 s.
2. Interrupt mid-sentence: playback stops, the reply addresses the interruption.
3. Goodbye isn't clipped before `end` (tune `estimateSpeechMs`).
4. **Verification call**: set `HARBOUR_BANK_VERIFY_PHONE` to a teammate, run the ambiguous-bank call, confirm the IVR rings, keypresses register, and the SMS + dashboard update.
5. Connect path with a real private `MEMBER_PHONE` once (whisper + bridge), then clear it for judging.
6. SMS delivery to guardian numbers (international from a US number; 10DLC if texting US numbers).
7. `twilio-wire.sh` updated the number's webhooks.
8. **Run the `eval` workflow** and put the metrics table in the submission and video.
9. Destroy → redeploy (`scope=app`) once.

## 4. Submission description (draft)

**Guardline: an AI trust intermediary for vulnerable people's phones.**
In Singapore, scam victims aged 65+ lose more per case than any other age group, and most impersonate a bank or government officer by phone. Existing tools mostly ask the person to spot the scam, or flag a suspicious number. Guardline takes the decision away from them. Their public number rings Guardline, a real-time voice agent; their handset has a private number only Guardline dials.

Guardline asks who's calling and why, then **resolves the uncertainty instead of guessing**. A delivery driver with nothing sensitive to ask gets put through with a whispered intro. Anyone claiming to be a bank, government agency, insurer or telco can't be connected on their word. Guardline checks their case reference with the organisation, or after the call **phones the organisation's official number from its directory** and asks, "Did you call Mdm Tan about this?" The family gets one actionable text with the answer and the official way to respond. Decisions are shown as evidence-backed states (verified, lower risk, uncertain, high risk), never a fake-precision score, and enforced by deterministic code that a manipulative caller can't talk around.

**How it uses Twilio:** a Programmable Voice number returns `<Connect><ConversationRelay>`. ConversationRelay handles speech recognition, ElevenLabs voices, turn-taking and barge-in over a signature-validated WebSocket to API Gateway + Lambda, where Claude streams replies and calls tools. Interruptions cancel generation and trim history to what was heard. Handoffs route through `<Connect action>` to a loop-guarded `<Dial>` with whisper. Verification uses outbound calls with `<Gather>`. `ForwardedFrom` and `StirVerstat` feed routing and evidence, and Programmable Messaging delivers results and PIN-protected family commands. Deployed with staged Terraform via GitHub Actions; evaluated with 40 simulated callers.
