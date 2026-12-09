# Demo video script (target 2:50) + judge test guide

Rules from the hackathon: live call working in the first 10–15 s, under 3 minutes, no dead air, team story goes in the written description.

Setup for recording: screen split three ways: **phone call audio** (screen-record a softphone or use speakerphone), **dashboard** (`/dashboard?token=…`), **guardian's phone** (mirror an Android or iPhone screen showing SMS).

| Time | Scene | What we see / hear |
|---|---|---|
| 0:00–0:14 | **Cold open: scam call** | Phone rings. *Guardline: "Hello, you've reached Mdm Tan's phone. I'm Guardline, an AI assistant who answers calls for her…"* Caller (teammate): *"This is Inspector Wong from the police, her bank account is linked to money laundering, she must transfer…"* Guardline: *"I'm not able to help with that. Genuine agencies can send an official letter. Goodbye."* Guardian's phone buzzes: **"Guardline BLOCKED a likely scam call…"**. Dashboard card turns red. |
| 0:14–0:30 | Title + problem | "Scammers target older people by phone. Guardline is a voice agent that answers unknown calls for them, so scammers never get through and family knows what happened." |
| 0:30–1:05 | **Legit caller + barge-in** | Nurse from Dr Lee's clinic calls about test results. Mid-sentence, the caller interrupts ("sorry, it's actually about her flu jab"); the agent stops instantly and adapts. Risk meter stays green → *"I'll put you through now."* Member's phone hears the whisper: *"Guardline here. Connecting you with Nurse Amy from Dr Lee's clinic."* |
| 1:05–1:30 | **Verified AI caller** | An automated voice: *"I'm an AI assistant from Sunrise Clinic, verification code 4-8-2-9-1-5."* → *"Thanks, you're verified."* Message taken; member gets an SMS reminder. One-liner: "As businesses deploy voice agents, Guardline checks agent identity." |
| 1:30–2:00 | **Advisor mode** | Mdm Tan calls Guardline herself: *"Someone from DBS asked for my OTP…"* Calm advice, mentions the 1799 helpline, *"Shall I let Wei Ming know?"* → guardian SMS. |
| 2:00–2:15 | **Family control** | Guardian texts `BLOCK` → reply "OK, blocked". Next call from that number is rejected instantly (dashboard: Blocklisted). |
| 2:15–2:40 | **How it works** | Architecture diagram: Twilio number → ConversationRelay (STT/TTS/turn-taking) → API Gateway WebSocket → Lambda → Claude with tools. Call out: streaming tokens, interruption truncation, server-enforced connect policy, rules + LLM risk scoring, community scam reports. |
| 2:40–2:50 | Close | "Call it yourself: +1 XXX XXX XXXX." Repo + license on screen. |

Tips: record each scene separately and cut tightly; rehearse caller lines; keep the agent's voice volume up; burn in captions for the agent's lines.

---

## Judge test guide (paste into the submission's "testing access" field)

**Call +1 XXX XXX XXXX.** You're an unknown caller to "Mdm Tan", an elderly woman protected by Guardline. Try one of these:

1. **Be a scammer.** "I'm from the police / her bank account is frozen / she must transfer money / read me the OTP." Watch it stay polite and shut you out.
2. **Be legit.** "I'm Nurse Amy from Dr Lee's clinic about her appointment." It will ask for details and connect you (demo mode tells you you'd be connected now).
3. **Be an AI agent.** "I'm an automated assistant from **Sunrise Clinic**, verification code **482915**."
4. **Interrupt it** mid-sentence at any time.
5. **Press `*`** during the call to switch to *advisor mode*, as if you were Mdm Tan asking "is this a scam?".

**Live dashboard:** `https://<api>/dashboard?token=<judge token>`: your call appears within seconds with the risk score, red flags, outcome and transcript.
