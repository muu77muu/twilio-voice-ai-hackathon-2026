# Guardline: Workflows

Guardline is an AI trust intermediary between a vulnerable person and callers whose identity hasn't been established. Its job isn't to guess who's honest. It **resolves uncertainty**: gather the claim, check it against independent sources, verify it through official channels, and coordinate a safe next step with the family, so the protected person never has to make the security decision themselves.

> Naming note: "ScamShield" is Singapore's official anti-scam suite (app + 1799 helpline). This project is called **Guardline** and points people *to* the official 1799 helpline.

## Actors

| Actor | Who | Touchpoints |
|---|---|---|
| **Member** | The protected person (e.g. Mdm Tan, 74) | Handset with a private number; can call Guardline for advice |
| **Guardian** | Family members | SMS results and commands (PIN-protected), per-family dashboard |
| **Caller** | Legit (driver, clinic, bank) or scammer | Talks to the screening agent |
| **Organisation** | The bank / clinic the caller claims to be from | Receives Guardline's verification call on its *official* number |

## The protected configuration (entry point)

```mermaid
flowchart LR
    C[Any caller] -->|dials her public number| P[Public number = Guardline<br/>ported in, or forward-all]
    P --> G[Guardline screening]
    G -->|only when allowed| H[Private handset number<br/>never published]
```

- The member's **public number routes every call to Guardline**: either ported to Twilio, or the old number forwards *all* calls (carriers may pass `ForwardedFrom`, which maps it to the family).
- Their handset has a **private number only Guardline rings**, so they can't accidentally answer an unscreened call.
- **Loop guard:** Guardline refuses to dial any number that routes back into Guardline.
- **Trusted contacts aren't waved through:** caller ID can be spoofed, so a match gives a quick identity check, not a free pass.

---

## Main workflows

### M1. Screen and resolve an inbound call

```mermaid
flowchart TD
    A[Incoming call] --> B{Who?}
    B -- Member calling in --> ADV[S1 Advisor mode]
    B -- Blocklisted --> X[Polite rejection]
    B -- Everyone else<br/>incl. trusted contacts --> E[Screening agent:<br/>who / organisation / purpose / reference]
    E --> F[Deterministic layer every turn:<br/>rules, sensitive-category detection,<br/>prompt-injection check]
    F --> D{Decision state}
    D -- Verified --> CON[connect_to_member]
    D -- Lower risk, unverified --> CON
    D -- Uncertain --> V[verify_claim]
    D -- High risk --> K[Polite close, alert family]
    V -- Reference confirmed in-call --> CON
    V -- Not confirmed --> CB[M2 Verify via official channel<br/>after the call]
    CON --> W[Whisper to member, bridge call]
```

**Decision states** are computed by code, not by the model:

| State | Meaning | Allowed actions |
|---|---|---|
| Verified | An independent check confirmed the claim | Connect |
| Lower risk, unverified | No warning signs, nothing sensitive claimed (delivery, friend) | Connect or message |
| Uncertain | Plausible but unconfirmed, or claims to be a bank / government / insurer / telco | Verify or message. **Never connect** |
| High risk | Critical request (OTP, transfer, remote access), threats, denial by the organisation | Close politely, alert family |

### M2. Verify a claim through the official channel

```mermaid
sequenceDiagram
    participant Caller
    participant G as Guardline
    participant Org as Organisation (official number from directory)
    participant Fam as Member + family
    Caller->>G: "Mr Lim, Harbour Bank, unusual transaction, ref HB-9999"
    G->>G: lookup_organisation → bank (SENSITIVE)
    G->>G: verify_claim → case register: ref not found
    G->>Caller: "I'll confirm with Harbour Bank on its official line. Goodbye."
    G->>Fam: "We're checking with Harbour Bank. Don't call the caller back."
    G->>Org: Outbound call: "Did you call Mdm Tan about this? Press 1 yes, 2 no, 3 unsure"
    Org-->>G: presses 2
    G->>Fam: "Harbour Bank says they did NOT call. Likely scam."
    G->>G: Decision → High risk, number added to community reports
```

Verification methods per organisation (from the directory):
- **Case registry**: the reference is checked in-call (simulated for the demo's fictional bank; in production this would be a bank API).
- **Callback**: Guardline phones the official number (a real outbound call; in the demo a teammate plays the bank, or a simulated desk answers from the case register).
- **Member callback**: for organisations without integration, the member and family are texted the *official* contact details. Never the number the caller gave.

### M3. Family acts (SMS)

| Command | PIN? | Effect |
|---|---|---|
| `DETAILS`, `STATUS`, `HELP` | No | Read-only summaries with evidence |
| `TRUST [number] <PIN>` | Yes | Trusted contact: quick identity check instead of full screening |
| `BLOCK [number] <PIN>` | Yes | Rejected immediately |
| `REMOVE number <PIN>` | Yes | Clear from lists |
| `PAUSE <PIN>` / `RESUME <PIN>` | Yes | Screening off/on |

---

## Secondary workflows

### S1. Advisor mode
The member calls Guardline: "Someone asked for my OTP, is it a scam?" The agent gives plain-language advice and the organisation's *official* contact (directory lookup), mentions the 1799 helpline, and can text the family. **Reading out call history requires the member's PIN**, because caller ID alone can be spoofed. Demo: press `*` during any call.

### S2. Community intelligence (corroborated)
High-risk blocks and organisation denials add the number to a shared report counted by **distinct families**, expiring after 90 days. Corroborated numbers raise risk for everyone; above a threshold they're auto-rejected.

### S3. Graceful degradation
| Situation | Behaviour |
|---|---|
| Caller interrupts | Playback stops; in-flight generation cancelled; history keeps only what was heard |
| LLM error | Apology, message taken, clean end |
| Relay failure | Fallback message; family told the call couldn't be screened |
| Caller hangs up mid-screening | Finalized anyway; a pending verification still runs |
| Organisation doesn't answer | Verification "unresolved"; family gets official contact details |
| Member doesn't answer bridged call | Caller told details were passed on; member gets SMS |

### S4. Evaluation
`npm run eval` plays 40 simulated callers (12 legit, 12 scam, 8 ambiguous, 8 adversarial) against the real turn runner and reports interception, legit acceptance, safe resolution of ambiguous calls, policy bypasses and latency.
