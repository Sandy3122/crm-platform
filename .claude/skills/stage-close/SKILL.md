---
name: stage-close
description: Close a stage the project way — readiness evaluation, gaps, decisions, documents to update, one owner-decision list, next-stage prompt.
disable-model-invocation: true
argument-hint: "<stage number and name>"
---

Close stage $ARGUMENTS. Do not mark it complete if a critical gap remains.

1. GitHub's run on the stage's last commit must be green. Ask `independent-reviewer` to check every proof claimed in this stage.
2. Readiness evaluation: proofs (PASS / PARTIAL / FAIL / NOT RUN), own-words checks with scores, the learning
   areas that moved, and whether development readiness changes (READY only when every list (a) proof passes and no
   critical gap is open; go-live also needs list (b)).
3. Unresolved gaps, critical first, each with an owner and the step that closes it.
4. Decisions recorded in this stage (PADR numbers, status).
5. Project Knowledge documents that must be updated, and what changes in each (00, 05 index, 05f, 06b, 07b, 08b,
   10b, 14 as needed). Prepare their updated text with `/sync-knowledge`.
6. ONE owner-decision list: numbered, each with the recommendation and the consequence of no.
7. The exact copy-paste prompt for the next stage (based on `docs/claude-code/MASTER_PROMPTS.md`).
