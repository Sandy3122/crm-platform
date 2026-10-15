---
name: plan-milestone
description: Break a milestone (M1–M14) or stage into agent-sized tasks with acceptance criteria in docs/build/TASKS-<id>.md, for the owner to approve before any code.
disable-model-invocation: true
argument-hint: "<M1..M14 | stage id>"
---

Plan $ARGUMENTS. No code in this command.

1. Check readiness: feature milestones (M1+) start only when every list (a) proof in `docs/status/PROOFS.md` is PASS.
   If not, say so and stop.
2. Ask `context-scout` for the milestone's scope (claude/14 section 4), its decisions (via the PADR locator, with
   precedence), its exit criteria, the proofs to re-run on product code, and the open owner questions it depends on.
3. Write `docs/build/TASKS-$ARGUMENTS.md` in the format of `docs/build/TASKS-S17.md`:
   - tasks small enough for one focused session each (one module slice, one table family, one endpoint group);
   - for each: id, status `todo`, dependencies, `gate: own-words <topic>` where the milestone prompt requires it,
     context (PADR numbers and document sections), steps, acceptance criteria that a test or command can prove,
     isolation cases to add, reviewers to run;
   - first task: the milestone's own-words check; last task: exit criteria verification and `/stage-close`.
4. List what the owner must decide or supply (with a recommended answer for each) separately at the top.
5. Present the plan and wait for approval. Then point `docs/status/STAGE17.md` (or the milestone status file) to the
   new task file.
