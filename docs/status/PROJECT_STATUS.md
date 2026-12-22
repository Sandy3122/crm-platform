# Project status — CRM platform

Last updated: 2026-12-22 (M11 released: tag `release/M11`; M12 is next).

This is the one-page, plain-words view of where the whole project stands: which milestones exist, what each one does,
what is done and what is pending. **Every agent updates this file whenever a task, a follow-up or a milestone is
completed, in the same change as the work** (rule in `AGENTS.md`, "Working rules"). Facts come from git (`git log`,
`git tag -l 'release/*'`, `gh pr list`), not from memory. Detail lives in the task files (`docs/build/`),
`docs/status/STAGE17.md` and `docs/status/PROOFS.md`; this file only summarises them.

## Summary

**11 of 15 milestones are built and released to `prod` (M1 to M11, plus the M10.1 follow-ups).**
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
| M11 Signup, plans, lifecycle | Plans and limits, usage page, billing, suspension, maintenance, export, restore, offboarding, self-serve signup | Released | 2026-12-22 |
| M12 Public API | Published API docs, partner change feed, sandbox tenant per partner | Not started | — |
| M13 Import tooling | Bulk import, including the Ledsak data of the first clinic | Not started | — |
| M14 AI features | Staff assist and patient assistant, built and switched off by default | Not started | — |
| M15 Operations readiness | AWS monitoring, alarms, runbooks, Terraform, the AWS proofs B1 to B13 | Not started | — |

Numbering: the owner reused the name M9 on 2026-12-07, so every milestone after it in the original plan
(`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §4) moved down by one: the plan's M10 is now M11, and so on.
Two UI tracks (UI0, UI1) and the Stage 17 foundation ran beside these and are merged.

## Current milestone: M12 is next, not planned yet

M12 is the public API: published API docs, a change feed for partners and a sandbox clinic per partner. It has no task
file yet; planning is the next step (`/plan-milestone M12`). Already known to belong to it:

| Item | Why |
|---|---|
| Set reminders up again after a restore or move | Today the system only prints a call list (patient safety); do this first |
| Complete the clinic export: messages, workflows, audit values | Deleting a clinic would lose this data; do this first |
| Remove a deleted clinic's sign-in identities and leftover setup secrets | They stay after offboarding today |
| Mark a failing partner webhook; filter the partner feed by visibility | Open gaps of proofs A3 and A5 |

M11, the last released milestone: task file `docs/build/TASKS-M11.md`, close note `docs/status/M11-CLOSE.md`.

## What is pending

The code for M1 to M11 is finished, but the product is not live: going live needs AWS, live vendor tests and the
owner's settings.

| Pending item | Why it matters | Who acts |
|---|---|---|
| M11 deploy notes: signup cap 0 until no old copy runs; role bootstrap before migrate | A wrong order breaks signup or the migration | Owner, at deployment |
| Reminders after a restore or a tenant move (patient safety) | The system prints a call list, but a person must check every booking until the automatic step is built (first in M12) | Build |
| Complete the clinic export (messages, workflows, audit values) | Deleting a clinic would lose this data; do not delete a real clinic before it is done (first in M12) | Build |
| Confirm the limit of 10 new clinics per internet address a day | The builder chose the number | Owner |
| S3 files adapter | Export, restore and offboarding work only in development until it exists | Owner (AWS) |
| AWS accounts and the first deployment | Nothing runs on AWS yet; `prod` is only a git marker | Owner |
| AWS proofs B1 to B13 | All NOT RUN: they need the AWS accounts (planned in M15) | Owner, then build |
| Live Unite proofs (Q-046 B) | Unite sync is proven only on the simulator; required before go-live | Owner |
| Live Meta lead ads and a real WhatsApp number | Built and tested on simulators only | Owner |
| Revenue reports (Q-018) | Built but hidden until the Unite finance link is verified | Owner |
| Go-live settings: SMTP mail, identity keys, operator issuers | Set at deployment; production refuses to start without some of them | Owner |
| Web bundle size | 556.6 of 560 kB at the M11 close; new screens may cross the limit | Build |

All 11 local proofs (A1 to A11) are PARTIAL. Each open gap is tied to a later milestone or to AWS; none is an
unowned failure. Details: `docs/status/PROOFS.md`.

## What comes next

1. Plan M12 Public API docs, partner feed and sandbox.
2. Build it, starting with the reminder step after a restore and the complete clinic export.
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
