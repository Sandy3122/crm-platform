# Project status — CRM platform

Last updated: 2026-12-24 (M11 released; M12 in progress, 39 of 39 build tasks done, the exit M12-20 is open).

This is the one-page, plain-words view of where the whole project stands: which milestones exist, what each one does,
what is done and what is pending. **Every agent updates this file whenever a task, a follow-up or a milestone is
completed, in the same change as the work** (rule in `AGENTS.md`, "Working rules"). Facts come from git (`git log`,
`git tag -l 'release/*'`, `gh pr list`), not from memory. Detail lives in the task files (`docs/build/`),
`docs/status/STAGE17.md` and `docs/status/PROOFS.md`; this file only summarises them.

## Summary

**11 of 15 milestones are built and released to `prod` (M1 to M11, plus the M10.1 follow-ups).**
M12 is in progress: 39 of 39 build tasks done, and the exit M12-20 is open (M12-06d, M12-02f, M12-29, M12-28, M12-06c, M12-02d, M12-06b, M12-25c, M12-02c, M12-06a, M12-27, M12-26, M12-15, M12-09, M12-13, M12-12a, M12-12b, M12-21, M12-02a, M12-02b, M12-02e, M12-02g, M12-02h, M12-03, M12-04, M12-05, M12-10, M12-11, M12-14, M12-16, M12-17, M12-18, M12-19, M12-22, M12-24, M12-25, M12-25b, M12-07 and M12-08). Three milestones (M13 to M15) have not started.

"Released to `prod`" means the code is marked as finished in git (tag `release/Mx`). Nothing runs on AWS yet:
deploying is still the owner's step. All 11 local proofs (A1 to A11) are PARTIAL: their open gaps are tied to a later
milestone or need AWS or live vendor access.

## Milestones

The plan has 16 milestones, built one after another (M16, ads, was added and its plan approved by the owner on 2026-12-23, to be built right after M12; the summary above still counts the first 15). When every task of a milestone is merged and its independent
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
| M12 Public API | Published API docs, partner change feed, sandbox tenant per partner; first the M11 follow-ups | In progress (planned) | — |
| M13 Import tooling | Bulk import, including the Ledsak data of the first clinic. An import must leave out people who were erased, with a test, before it is released (M12-02f-F4) | Not started | — |
| M14 AI features | Staff assist and patient assistant, built and switched off by default | Not started | — |
| M15 Operations readiness | AWS monitoring, alarms, runbooks, Terraform, the AWS proofs B1 to B13 | Not started | — |
| M16 Ads | UTM values and click ids saved with each lead, one incoming webhook for any website, a side menu that shows Automations, Ads, Products, Team and Developers instead of hiding them in Settings, a flexible automation builder with Setups, campaign reports; then lead results back to Meta, WhatsApp ads and Google | Plan approved 2026-12-23, built right after M12 (`docs/build/TASKS-M16.md`) | — |

Numbering: the owner reused the name M9 on 2026-12-07, so every milestone after it in the original plan
(`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §4) moved down by one: the plan's M10 is now M11, and so on.
Two UI tracks (UI0, UI1) and the Stage 17 foundation ran beside these and are merged.

## Current milestone: M12 Public API (planned 2026-12-22)

M12 is the public API: published API docs, a change feed for partners with signed webhooks, and a sandbox clinic per
partner. It starts with the patient-safety and data-loss follow-ups from M11. Task file: `docs/build/TASKS-M12.md`.
Tasks of different lanes can be built at the same time; inside a lane they go in order.

| Task | What it does | Lane | Status |
|---|---|---|---|
| M12-01 | Own-words check | — | Waived |
| M12-02a | A moved clinic can only live in one place, so no double reminders | A | Done 2026-12-23 |
| M12-02g | Two restores or moves into one clinic at the same moment take turns (found by GitHub) | A | Done 2026-12-23 |
| M12-02b | Read Unite once before a restored clinic reopens | A | Done 2026-12-23 |
| M12-02e | Free the old clinic's WhatsApp number and Meta Page in a move, and connect them in the new one | A | Done 2026-12-23 |
| M12-02h | A restore or move that stopped is fully finished by the next run, and roles that lack a permission are listed by name | A | Done 2026-12-23 |
| M12-02c | Set reminders up again after a restore or move (patient safety) | A | Done 2026-12-23 |
| M12-02d | A move uses an export made after the old clinic was frozen, so no late change is lost | A | Done 2026-12-23: maintenance waits for open requests, a failed message told in that time is not lost, and the export for a move is made after the old clinic is closed |
| M12-02f | People erased in the old clinic stay erased in the new one (privacy) | A | Done 2026-12-24 |
| M12-03 | Export and restore: workflows, notification settings, templates (templates of a moved clinic come with M12-02e, its reminders with M12-02c) | A | Done 2026-12-23 |
| M12-04 | Export and restore: messages and messaging choices | A | Done 2026-12-23 |
| M12-05 | Export and restore: forms, lead history, record links; a damaged export stops a deletion and is made again | A | Done 2026-12-23 |
| M12-06a | Export and restore: booking details, settings, access history | A | Done 2026-12-23 |
| M12-06a-F1 | The second run of a move ends within the time limit (made-up data on a developer's Mac, up to 500,000 rows; production not measured) | A | Done 2026-12-23 |
| M12-06b | Export and restore: connected systems and money | A | Done 2026-12-23 |
| M12-06c | Deleting a clinic also removes keys that nothing points to any more | C | Done 2026-12-24 |
| M12-06d | A late WhatsApp or Meta connection cannot be left in a deleted clinic (split off M12-06c). Also repaired here: giving a Facebook Page a new token could, after a crash and a short fault at Meta, leave the Page without a token, and its leads were not read; and a WhatsApp number that was just connected could, after a crash, lose its keys | C | Done 2026-12-24 |
| M12-07 | Offboarding removes secrets of unfinished WhatsApp and Meta setups; old messages of a moved clinic are cleared | C | Done 2026-12-23 |
| M12-08 | A new clinic can only be created in the first state | C | Done 2026-12-23 |
| M12-09 | Remove sign-in identities nobody uses any more | C | Done 2026-12-23 |
| M12-10 | Feed: merge target, a position to resume from, daily clean-up | B | Done 2026-12-23 |
| M12-11 | Feed: a partner sees only what it may see (closes a gap of A5) | B | Done 2026-12-23 |
| M12-12a | Webhooks: the address check and the signature | B | Done |
| M12-12b | Webhook endpoints: tables, permission, keys, routes | B | Done 2026-12-23 |
| M12-13 | Webhook delivery: send, retry, mark failing (closes a gap of A3) | B | Done 2026-12-23 (proof A3 re-run recorded) |
| M12-14 | Webhook history, replay, test ping | B | Done 2026-12-23 |
| M12-15 | Settings screen for webhooks and partner usage | B | Done 2026-12-23; the bundle fits (557.8 of 560 kB) but only 2 kB is left, and the start page loads about 7 kB more |
| M12-16 | Usage per partner, deprecation notices | D | Done 2026-12-23 |
| M12-17 | Partner API test list: map it and fill the gaps | D | Done 2026-12-23; two points wait for M12-20 and M15 |
| M12-18 | API docs, style guide, partner guides, changelog | D | Done 2026-12-23 |
| M12-19 | Sandbox clinic per partner | C | Done 2026-12-23 |
| M12-21 | Erasing a person also clears raw and queued WhatsApp messages; raw messages are cleared after 30 days (privacy, built early) | C | Done |
| M12-22 | The background worker keeps running when the database refuses one result (found in a review) | B | Done 2026-12-23 |
| M12-24 | Background work starts on time again after a large backlog, and a worker that cannot take work says so | B | Done 2026-12-23 |
| M12-25 | A ready role for partner programs, so a partner can use the change feed and webhooks | B | Done 2026-12-23 |
| M12-25b | Settings: list of a partner's programs, stop an old key, disable | B | Done 2026-12-23 in a smaller cut; the registering form came with M12-25c |
| M12-25c | Register a partner's program on the screen, give it a new key or other roles | B | Done 2026-12-23 (ui review: ready). The owner said "Yes, raise the JavaScript limit to 570 kB." on 2026-12-23 (566.64 kB used). Open: the roles of a client have no version yet (backend follow-up: ETag and If-Match on `PUT .../grants`), and the shell's Lock button does nothing (owner item 14 in the task file) |
| M12-26 | Two runs of the sandbox command at once: the second address is refused (a chance failure on main) | C | Done 2026-12-23 |
| M12-27 | "Shared" on a phone number counts only the contacts you may see (privacy, found in a review) | B | Done 2026-12-23 (isolation audit: safe to merge) |
| M12-28 | A clinic that is closing or in maintenance sends nothing more, also not a message a worker had already taken; its export waits for such work (found by a close test) | C | Done 2026-12-24 |
| M12-29 | The command that makes the database roles stops when a password is missing or stands in our code, so a real database never gets it | C | Done 2026-12-24 |
| M12-20 | Exit: partner test end to end, proofs, review, release | — | In progress: the partner test is done (2026-12-23); the rest is to do |

M11, the last released milestone: task file `docs/build/TASKS-M11.md`, close note `docs/status/M11-CLOSE.md`.

## What is pending

The code for M1 to M11 is finished, but the product is not live: going live needs AWS, live vendor tests and the
owner's settings.

| Pending item | Why it matters | Who acts |
|---|---|---|
| Note to businesses with active "new lead" automations (M16-01a, repaired 2026-12-23) | After the release these automations also start for Meta and website leads, so staff get more tasks and notices. Text: `docs/runbooks/note-new-lead-automations.md` | Owner, before the release |
| M16: Google sign-in verification, Meta business verification and app | Outside approval can take weeks; sending results stays off without it | Owner |
| M11 deploy notes: signup cap 0 until no old copy runs; role bootstrap before migrate | A wrong order breaks signup or the migration | Owner, at deployment |
| No move, restore or deletion of a real clinic yet | The clinic export is complete since M12-06b. A late change is no longer missed since M12-02d, and an erasure no longer since M12-02f. The second run of a move ends within the time limit since M12-06a-F1. How long a move takes in production is not measured | Operator, before the first move |
| Erasing a person leaves their raw WhatsApp messages in the incoming store | Built (M12-21, done). After the deployment, when no old copy of the app runs, run `npm run ops:clear-erased-messages` once for people erased earlier | Operator, after the deployment |
| A restore can put two visits at one time, without the overbooking permission (M12-06a; exception to proof A8) | It happens only when a lost visit comes back and its time was given away. Both visits are real, so it is kept, marked and listed. Recommended: accept | Owner |
| Two acceptance criteria of M12-06a have other words than planned | The task file shows the old and the new words and why. Recommended: accept | Owner |
| After a lost Unite connection, a new one made by hand can bring the visits of the last 30 days twice (M12-06b) | No patient gets a message by it, but the visit numbers are too high. The operator has a safe way. Recommended: Settings warns before such a connection is bound, and lets the business go on (item 17 in the task file) | Owner, then build |
| The written note of an emergency access is not in the export | It can hold health information, so it is named as left out before a clinic is deleted. Recommended: accept | Owner |
| May an erased person be entered again on purpose (item 16 in the task file; does not block) | Today anybody who may add a customer can do it and is told nothing. Recommended: staff yes, with a warning that does not block; partner programs no | Owner, then build |
| May the job that deletes the rest of an erased person's data also run in maintenance and while a business is being deleted (item 20 in the task file; does not block) | Today it waits, so a move can need one more opening of the old clinic. Recommended: yes; it changes PADR-100 | Owner, then build |
| How long to keep raw Meta lead ads and website form entries | WhatsApp messages are cleared after 30 days (owner, 2026-12-22); these two are kept for good today. Recommended: 30 days | Owner |
| First partner, public address for the API docs, production secret store | Webhooks cannot run in production without the secret store, and no clinic can be deleted there: the deletion is refused, because nobody could say whether a key stays behind (M12-06c; owner list, item 22). The operator's command must use the same store as the API and the worker: with another one it reports 0 and nobody notices | Owner |
| Give older clinics and sandboxes the role "Partner program" | Run `tools/ops/backfill-role-templates.ts` once, dry run first (`docs/runbooks/partner-sandbox.md` section 6) | Operator, after the deployment |
| May a partner see Deals and tasks, and may a program ever see sensitive, health or clinical fields? | Both are closed today by the coordinator's choice, not the owner's. Recommended: keep the second closed for good; open the first when amounts and free text have rights of their own | Owner |
| The patient's name in a list of conversations, for partners | A rename is not told in the change feed, so a partner that saves the name keeps the old one. The guide warns, and our sample does not save it. Recommended: leave it so until a partner needs the name there (`docs/build/TASKS-M12.md`, "Needs the owner's yes", item 9) | Owner |
| Call limits per plan are not built; plan 2's higher number is used nowhere | Build it or take the number out of the plan | Owner |
| Confirm the limit of 10 new clinics per internet address a day | The builder chose the number | Owner |
| S3 files adapter | Export, restore and offboarding work only in development until it exists | Owner (AWS) |
| AWS accounts and the first deployment | Nothing runs on AWS yet; `prod` is only a git marker | Owner |
| The database roles on AWS | The database user AWS gives us has fewer rights than ours here. Tried with a stand-in user on a container, not on AWS: the command that makes the roles stops half-way. To be solved before the first deployment (M12-29) | Build, with the AWS accounts |
| First set-up of a production database, not before M12-29-F1 is done | If the set-up command stops half-way, a second run says the database is ready although it is not finished. Small repair | Build, before the first deployment |
| Indexes after the first deployment | Until now an index is made inside an ordinary migration, because nothing is live. Once a release is live, an index on a growing table gets its own no-transaction migration with `create index concurrently` (rule in migration 000043) | Build, from the first deployment on |
| AWS proofs B1 to B13 | All NOT RUN: they need the AWS accounts (planned in M15) | Owner, then build |
| Live Unite proofs (Q-046 B) | Unite sync is proven only on the simulator; required before go-live | Owner |
| Writing to Unite stays switched off (`writesEnabled`) until M12-28-F1 is done | A change a worker already holds could still reach Unite after a clinic is closed or put in maintenance. Do not switch it on for any clinic before that, and not before the live write test agreed with Unite | Build, then owner |
| Live Meta lead ads and a real WhatsApp number | Built and tested on simulators only | Owner |
| Revenue reports (Q-018) | Built but hidden until the Unite finance link is verified | Owner |
| No move of a real clinic with partners' programs before M12-02f-F1 is merged | Nothing tells a partner of the last erasures but a step by hand in the runbook | Build, then operator |
| Go-live settings: SMTP mail, identity keys, operator issuers | Set at deployment; production refuses to start without some of them | Owner |
| Network rules for the webhook worker | It must not reach our own network, and needs its own outgoing IP address (STAGE17 item 93); before webhooks run on AWS | Owner (AWS) |
| Web bundle size | 566.77 of 570 kB after M12-02f (the owner raised the limit from 560 kB on 2026-12-23); only 4 kB is left | Build |

All 11 local proofs (A1 to A11) are PARTIAL. Each open gap is tied to a later milestone or to AWS; none is an
unowned failure. Details: `docs/status/PROOFS.md`.

## What comes next

1. Close M12 (M12-20): the proofs, the independent review of the milestone and the release.
   Before the first deployment also M12-29-F1 and the database roles on AWS (table above).
2. Owner: no M12 task waits for an answer. Still open:
   how long to keep raw Meta lead and website form entries, and the owner items in the table above.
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
