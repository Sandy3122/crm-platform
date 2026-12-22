# Project status — CRM platform

Last updated: 2026-12-22 (M11-17 exit built on branch `m11-17-exit`; M11-14 in review as PR #242).

This is the one-page, plain-words view of where the whole project stands: which milestones exist, what each one does,
what is done and what is pending. **Every agent updates this file whenever a task, a follow-up or a milestone is
completed, in the same change as the work** (rule in `AGENTS.md`, "Working rules"). Facts come from git (`git log`,
`git tag -l 'release/*'`, `gh pr list`), not from memory. Detail lives in the task files (`docs/build/`),
`docs/status/STAGE17.md` and `docs/status/PROOFS.md`; this file only summarises them.

## Summary

**10 of 15 milestones are built and released to `prod` (M1 to M10, plus the M10.1 follow-ups). M11 is closing:
13 of its 17 tasks are done and merged, M11-01 was waived, M11-14 (offboarding) is merging, M11-16 is merged but stays
in progress until the milestone browser run passes, and M11-17 (the exit) is built.**
Four milestones (M12 to M15) have not started.

"Released to `prod`" means the code is marked as finished in git (tag `release/Mx`). Nothing runs on AWS yet:
deploying is still the owner's step. All 11 local proofs (A1 to A11) are PARTIAL: their open gaps are tied to a later
milestone or need AWS or live vendor access.

## Milestones

The plan has 15 milestones, built one after another. When every task of a milestone is merged and its independent
review passes, `prod` is fast-forwarded from `main` and tagged `release/Mx`.

| Milestone | What it does | Status | Released on |
|---|---|---|---|
| M1 Core records | Contacts, companies, inquiries, deals, tasks and the conversation shell; merge and erasure of a person | Released | 2026-12-11 |
| M2 Scheduling and calendar | Bookings, availability, day and week calendar, no double-booking | Released | 2026-12-11 |
| M3 Unite adapter | Syncs bookings, patients and finance with the Unite EMR (built against a simulator) | Released | 2026-12-11 |
| M4 Inbound and WhatsApp | One inbox for incoming messages; WhatsApp through Gallabox; opt-in and opt-out | Released | 2026-12-11 |
| M5 Meta lead ads | Facebook and Instagram lead forms become contacts and inquiries, with ad attribution | Released | 2026-12-11 |
| M6 Workflows and templates | Reminders and automations on a timeline, message templates, builder screen | Released | 2026-12-11 |
| M7 Reporting | Dashboards: work queues, funnel by source, referrals, activity, ad results; revenue built but hidden | Released | 2026-12-11 |
| M8 Search | One search box: names in Arabic and Indian scripts, phone numbers, Unite PIN | Released | 2026-12-11 |
| M9 Gaps, IP limits, catalogue | Workflow proof gaps (A4), IP address restrictions, product catalogue | Released | 2026-12-21 |
| M10 Admin and access | Operator access, second factor (TOTP), service clients, field visibility, data classification; follow-ups as M10.1 | Released | 2026-12-21 |
| M11 Signup, plans, lifecycle | Plans and limits, usage page, billing, suspension, maintenance, export, restore, offboarding, self-serve signup | Closing (exit built) | — |
| M12 Public API | Published API docs, partner change feed, sandbox tenant per partner | Not started | — |
| M13 Import tooling | Bulk import, including the Ledsak data of the first clinic | Not started | — |
| M14 AI features | Staff assist and patient assistant, built and switched off by default | Not started | — |
| M15 Operations readiness | AWS monitoring, alarms, runbooks, Terraform, the AWS proofs B1 to B13 | Not started | — |

Numbering: the owner reused the name M9 on 2026-12-07, so every milestone after it in the original plan
(`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §4) moved down by one: the plan's M10 is now M11, and so on.
Two UI tracks (UI0, UI1) and the Stage 17 foundation ran beside these and are merged.

## Current milestone: M11 in detail

Task file: `docs/build/TASKS-M11.md`. Started 2026-12-22. Thirteen tasks are done and merged, M11-14 is merging (PR
#242), M11-16 is merged and waits for the milestone browser run, M11-17 is built, and the own-words check (M11-01) was waived by the owner. Close note:
`docs/status/M11-CLOSE.md`.

| Task | What it does | Status |
|---|---|---|
| M11-01 | Own-words check before the build | Waived |
| M11-02 | Plans stored as data; each clinic has a plan (migration 000063) | Merged |
| M11-03 | Caps on Locations and staff seats, checked before work starts | Merged |
| M11-04 | Usage numbers, daily notices at 100%, WhatsApp volume (000064) | Merged |
| M11-05 | Usage and plan screen | Merged |
| M11-06 | Billing: 3/6/12-month bundles, invoices, renewal reminders (000065) | Merged |
| M11-07 | Suspension: patient reminders keep going, one holding reply a day (000066) | Merged |
| M11-08 | Commands to suspend, reactivate, extend, set maintenance (000067) | Merged |
| M11-09 | What the system does during maintenance | Merged |
| M11-10 | Files helper with local encryption | Merged |
| M11-11 | Export of a clinic's data (000068) | Merged |
| M11-12 | Restore and move, part 1: configuration, contacts, companies (000069), PR #237 | Merged |
| M11-13 | Restore and move, part 2: everything else, PR #238 | Merged |
| M11-14 | Offboarding a clinic, with a person approving (000071), PR #242 | Merging; done after the follow-up test |
| M11-15 | Self-serve signup (backend) (000070), PR #241 | Merged |
| M11-16 | Signup, billing and suspension screens (PRs #233, #236, #240) | In progress: all parts merged; waits for the milestone browser run (GitHub run 51025099903) |
| M11-17 | Exit: a new clinic from signup to its first WhatsApp message (test), proofs, close note | Built, PR open |

## What is pending

The code for M1 to M10 is finished, but the product is not live: going live needs AWS, live vendor tests and the
owner's settings.

| Pending item | Why it matters | Who acts |
|---|---|---|
| Merge M11-14 (PR #242) and M11-17; the independent review; the milestone browser run; `release/M11` | M11 cannot close without them | Build |
| M11 deploy notes: signup cap 0 until no old copy runs; role bootstrap before migrate | A wrong order breaks signup or the migration | Owner, at deployment |
| Reminders after a restore or a tenant move (patient safety) | A moved tenant and restored bookings get no reminders until the re-arm step is built (B11, M14) | Owner, then build |
| S3 files adapter | Export, restore and offboarding work only in development until it exists | Owner (AWS) |
| AWS accounts and the first deployment | Nothing runs on AWS yet; `prod` is only a git marker | Owner |
| AWS proofs B1 to B13 | All NOT RUN: they need the AWS accounts (planned in M15) | Owner, then build |
| Live Unite proofs (Q-046 B) | Unite sync is proven only on the simulator; required before go-live | Owner |
| Live Meta lead ads and a real WhatsApp number | Built and tested on simulators only | Owner |
| Revenue reports (Q-018) | Built but hidden until the Unite finance link is verified | Owner |
| Go-live settings: SMTP mail, identity keys, operator issuers | Set at deployment; production refuses to start without some of them | Owner |
| Web bundle size | 557.7 of 560 kB at the M10 close; new screens may cross the limit | Build |

All 11 local proofs (A1 to A11) are PARTIAL. Each open gap is tied to a later milestone or to AWS; none is an
unowned failure. Details: `docs/status/PROOFS.md`.

## What comes next

1. Merge M11-14 (PR #242) and M11-17, then the independent review and the browser run, which close M11 and tag
   `release/M11`.
2. Then M12 Public API docs, partner feed and sandbox (it also takes the A3 and A5 (2) gaps moved from M11).
3. Owner, in parallel: AWS accounts, live Unite and Meta access, and the go-live settings, so M15 and go-live are not
   held up.

## How to update this file

- **A task is merged:** change its row in the current-milestone table, the counts in the summary and that section's
  first lines, the pending table, "What comes next", and the "Last updated" line.
- **A milestone closes:** set its row to Released with the date of its `release/Mx` tag, replace the current-milestone
  section with the next milestone's task list, and update the summary counts.
- **Something new is pending or settled** (an owner decision, a live proof, a deployment): add or remove its row in
  the pending table.
- Keep it short and in plain words. Detail belongs in the task file, `STAGE17.md` and `PROOFS.md`.
