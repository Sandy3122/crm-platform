---
name: run-proof
description: Run one proof from claude/14 section 2 and record its result with evidence.
disable-model-invocation: true
argument-hint: "<A1..A11 | B1..B13>"
---

Run proof $ARGUMENTS.

Delegate to the `proof-runner` subagent with the proof ID. Then ask `independent-reviewer` to check the
criteria-to-test mapping it reports. Only when the reviewer finds every criterion PROVEN is the proof PASS;
otherwise record PARTIAL with the missing criteria as next steps in `docs/status/STAGE17.md`.

List (b) proofs (B1–B13) need the AWS accounts: if they do not exist, record NOT RUN with "needs AWS accounts" and
stop. Never run anything against production or with real patient data.
