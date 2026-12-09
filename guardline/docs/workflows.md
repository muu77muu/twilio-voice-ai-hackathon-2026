# Guardline — Workflows

Guardline is an AI call gatekeeper for people who are vulnerable to phone scams (typically elderly parents or grandparents). Unknown callers are answered by a voice agent that screens them like a sharp, polite receptionist. Legitimate callers get through; scammers get politely shut out; the family is told what happened.

> Naming note: "ScamShield" is the name of Singapore's official government anti-scam suite (app + 1799 helpline). This project uses the working name **Guardline** to avoid confusion, and *points people to* the official 1799 helpline rather than competing with it.

## Actors

| Actor | Who | Touchpoints |
|---|---|---|
| **Member** | The protected person (e.g. Mdm Tan, 74) | Their own phone; can call Guardline for advice |
| **Guardian** | Family member(s) looking out for the member | SMS alerts + SMS commands, web dashboard |
| **Caller** | Anyone phoning the member: legit (clinic, delivery, friend) or scammer | Talks to the screening agent |
| **AI caller** | Another company's automated voice agent | Screened, can prove identity with a verification code |
| **Guardline line** | A Twilio number in front of the member's phone (member forwards unknown/unanswered calls to it, or publishes it as their contact number) | — |

---

## Main workflows

### M1. Screen an inbound call (core loop)

```mermaid
flowchart TD
    A[Incoming call to Guardline line] --> B{Who is calling?}
    B -- Member's own phone --> ADV[S1 Advisor mode]
    B -- On member's allowlist --> D[Dial member directly]
    B -- On member's blocklist --> X[Polite rejection + hang up<br/>logged as blocked]
    B -- Protection paused --> D
    B -- Unknown --> C[Pre-call signals:<br/>community reports, line type,<br/>withheld / foreign caller ID]
    C --> E[ConversationRelay session:<br/>screening agent greets caller]
    E --> F[Agent asks: who are you,<br/>which organisation, what is it about,<br/>callback number]
    F --> G[Each caller turn: rule engine + LLM<br/>assessment update the risk score]
    G --> H{Decision}
    H -- Low risk, caller legit --> I[connect_to_member<br/>server re-checks risk]
    H -- Medium / unclear --> J[take_message]
    H -- High risk --> K[end_call: polite close,<br/>never confirms member details]
    I --> L[Whisper summary to member,<br/>then bridge the call]
    J --> M[Message saved]
    K --> N[Number added to community reports]
    L & M & N --> O[M2 Notify family]
```

Key rules the agent never breaks:
- Never reveals anything about the member (address, schedule, bank, whether they live alone, whether they are home).
- Never transfers a caller whose combined risk is above the connect threshold: the server enforces this even if the model asks to connect.
- Never accuses. High-risk callers get a neutral close: *"I'm not able to help with that. If this is official, please send a letter. Goodbye."*
- Speaks in short, natural sentences; can be interrupted at any time (barge-in).

### M2. Notify the family (post-call)

```mermaid
sequenceDiagram
    participant G as Guardline
    participant Gu as Guardian(s)
    participant M as Member
    G->>G: Finalize call (idempotent)
    alt High risk (blocked)
        G->>Gu: SMS alert: claimed identity, red flags, score.<br/>Reply BLOCK / TRUST / DETAILS
        G->>M: SMS: "Guardline stopped a suspected scam call. Real officials never ask for money or OTPs by phone. Unsure? Call 1799."
    else Message taken
        G->>M: SMS: who called, why, callback number
        G->>Gu: SMS summary (if alert level = medium)
    else Connected
        G->>Gu: (optional) SMS: connected call from X
    end
    G->>G: Dashboard entry updated
```

### M3. Guardian acts on an alert (SMS commands)

| Command | Effect |
|---|---|
| `DETAILS` | Full summary of the latest screened call (claimed identity, purpose, red flags) |
| `TRUST` / `TRUST +6591234567` | Add the last caller (or a number) to the allowlist: next time they ring straight through |
| `BLOCK` / `BLOCK +6591234567` | Add to the blocklist: rejected immediately |
| `REMOVE +6591234567` | Remove from allow/blocklist |
| `PAUSE` / `RESUME` | Turn screening off/on (e.g. while expecting a delivery) |
| `STATUS` | Protection state + last 3 calls |
| `HELP` | Command list |

---

## Secondary workflows

### S1. Advisor mode: "Is this a scam?" (member calls Guardline)
The member calls the Guardline number from their own phone. The agent switches persona to a calm advisor:
1. "Did someone call or message you that you're unsure about?"
2. Listens to the story, asks gentle clarifying questions.
3. Explains the red flags in plain words, recommends concrete next steps (hang up, don't transfer, don't share OTP, call the bank via the number on the card, call the 1799 ScamShield helpline).
4. Can tell the member about recent screened calls ("Yes, someone claiming to be from DBS called at 2pm; I didn't put them through").
5. Offers to alert the family: `notify_guardians` sends an SMS.

*Demo shortcut:* in demo mode a caller can press `*` to switch to advisor mode, so judges can try it from any phone.

### S2. Verified AI caller (agent-to-agent identity)
More and more businesses will phone people with AI agents. Guardline treats them as callers that must prove who they are:
1. Agent asks: "Are you an automated assistant? Please state your organisation and verification code."
2. `verify_ai_agent(org, code)` checks the **verified agent registry** (seeded: e.g. *Sunrise Clinic*, code `482915`).
3. Verified → risk capped low (unless a critical red flag appears) → message taken or connected.
4. Unverified AI caller asking for money/OTP → high risk.

This is the hook to the longer-term vision: replace codes with signed, scoped agent credentials (e.g. Twilio Agent Identity / OAuth tokens).

### S3. Community scam number intelligence
- Every high-risk outcome increments a shared `REPORT#<number>` counter (across all families).
- At call start, the count is injected into the agent's context and the risk score.
- Numbers above the auto-reject threshold are rejected without a conversation.

### S4. Onboarding a family (seed / config)
For the hackathon a seed script (run by the `seed` stage of the deploy pipeline) creates: the member profile, the Guardline line mapping, guardian phone roles, starter allow/blocklist and the verified agent registry. A self-serve onboarding flow (SMS `JOIN`) is future work.

### S5. Graceful degradation & error handling
| Situation | Behaviour |
|---|---|
| Caller interrupts the agent | Playback stops; history keeps only what was actually spoken; in-flight generation is cancelled |
| LLM error / timeout | Agent says it's having trouble, takes a message, ends cleanly |
| WebSocket / Relay failure (`SessionStatus=failed`) | Action URL plays a fallback message, family is alerted that a call couldn't be screened |
| Caller hangs up mid-screening | `$disconnect` finalizes the call: alert still sent if risk was elevated |
| Member doesn't answer the bridged call | Caller hears "they couldn't take your call, I've passed on your message" |
| Long-winded caller | After ~8 turns the agent wraps up and takes a message |

### S6. Dashboard (guardian / judge view)
A token-protected web page lists recent screened calls live: time, masked number, claimed identity, purpose, risk meter, outcome, red flags, message and transcript. Judges can watch their own test call land there seconds after hanging up.

---

## State per call

```
CALL#<id>/META      status, from, to, memberId, mode, risk{score,band,flags,llm,rules},
                    claimedIdentity, purpose, verifiedAgent, outcome, message, activeTurnId
CALL#<id>/MSG#...   transcript entries (user / assistant, truncated on interrupt)
MEMBER#<id>/CALLREF#<ts>#<id>   denormalized summary for dashboard + SMS commands
```
