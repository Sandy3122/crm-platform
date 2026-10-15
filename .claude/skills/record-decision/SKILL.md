---
name: record-decision
description: Record an architecture decision or amendment in the project structure and add it to the owner-decision list.
disable-model-invocation: true
argument-hint: "<short title>"
---

Record the decision: $ARGUMENTS

1. Ask the `decision-recorder` subagent for a draft (it checks existing decisions and current sources).
2. Review the draft yourself against CLAUDE.md's rules; fix gaps.
3. Append it to `docs/decisions/05f_CRM_DECISIONS_STAGE17-.md` with status PROPOSED (or RECORDED when it is a
   mentor choice inside scope the owner already delegated, saying which decision delegated it). Update the next
   number in CLAUDE.md.
4. Add one line to the owner-decision list in `docs/status/STAGE17.md`: what to accept, the recommendation, and
   what happens if the owner says no.
5. Never mark it ACCEPTED yourself.
