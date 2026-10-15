---
name: own-words-check
description: Ask one own-words architecture check (multiple choice with a one-line reason), wait, then score and record it.
disable-model-invocation: true
argument-hint: "<topic, e.g. Observability | liveness | Testing>"
---

Run one own-words check on: $ARGUMENTS

Asking:
- Read the relevant decisions first (CLAUDE.md lists where). Build ONE realistic scenario from this project (the
  first clinic, the shared database, the work queue, Unite, WhatsApp), not a textbook definition.
- Four options, A–D. Exactly one is best. The wrong options are plausible misconceptions, including one that is
  right for a different condition. Do not reveal the answer.
- Ask for "a letter and one line on why, in your own words". Then stop and wait.

Scoring (after the owner answers):
- 4: right choice, reason names the mechanism and its limit. 3: right choice and mechanism, misses a consequence or
  limit. 2: right choice for a partly wrong reason, or wrong choice with a mostly right mechanism. 1: wrong with a
  misconception. 0: no reasoning.
- Count it only if it is the owner's own words. If they say another tool or person drafted it, explain the answer
  and do not count it.
- Explain the answer: why the right option is right, why each other option fails, the misconception if any, and
  what the design does about it. Keep it short.
- Record in `docs/status/STAGE17.md` (checks table: date, topic, choice, score, counted yes/no, what was missed) so
  it can be copied to Project Knowledge `claude/06b`.
