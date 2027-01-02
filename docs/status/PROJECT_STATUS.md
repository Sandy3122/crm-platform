# Project status — CRM platform

Last updated: 2027-01-02 (template dialog follow-up on branch `m15-fu-templates`: when staff send a template with a photo, video or PDF in its header or a link button, the dialog now has a Media tab and a Link buttons tab, and the buttons are sent the way Gallabox publishes them; reviewed and fixed (new proposed decision PADR-112 waits for the owner, with one API line for the oasdiff check); not pushed, not deployed. Before that, M15-L6 on branch `m15-leadlog-v2`: the Lead log lists everything that came in, like an API log, with the UTM values, the HTTP code and a "Log details" view; responsive; no migration; live on AWS from `a7456598` (image `a7456598d278`, task definitions revision 17), PR #369 green, the owner approved the 14 additive API lines). M15 is live and in `main` at schema 116 (PR #368, `1268800c`): internal notes, quick replies, sending photos and files, and AI in the inbox. Before that, 2027-01-01 (M15 on AWS: branch `m15-delete` @ `de8dc3de` is live, schema 111: WhatsApp photos, voice notes, videos and files are saved and shown in the chat, the Lead log shows Meta ad names, the delete follow-ups and three inbox fixes; not in `main` yet, not pushed). Before that, 2026-12-30 (M15 starter: the CRM runs on AWS for the first time, in a lean one-server setup for Magnum (PADR-104, branch `m15-starter-infra`); its web address waits for the DNS step of the owner. Before that, 2026-12-28: M17 operator console released: #364 merged into `main`, `prod` and tag `release/M17` at `7012d8f9`, GitHub's full run 52225326116 green with the browser tests; not deployed. M16 released: `prod` and tag `release/M16`; M15 has #353, #354, #357 and #355 in `main`, nothing on AWS).

This is the one-page, plain-words view of where the whole project stands: which milestones exist, what each one does,
what is done and what is pending. **Every agent updates this file whenever a task, a follow-up or a milestone is
completed, in the same change as the work** (rule in `AGENTS.md`, "Working rules"). Facts come from git (`git log`,
`git tag -l 'release/*'`, `gh pr list`), not from memory. Detail lives in the task files (`docs/build/`),
`docs/status/STAGE17.md` and `docs/status/PROOFS.md`; this file only summarises them.

## Summary

**12 of 15 milestones are built (M1 to M12, plus the M10.1 follow-ups).** M1 to M11 are released to `prod`; M12 is closed and is released with the tag `release/M12`, after one last green full run.
M16 (ads) is released; part 1 of M15 (the first empty environment on AWS) started beside it on 2026-12-26 and its first part is in `main` (#353). M17 (the operator console) is released (2026-12-28); next M13 (import tooling, no task file yet); M14 when wanted.

"Released to `prod`" means the code is marked as finished in git (tag `release/Mx`). Since 2026-12-30 the starter runs on AWS (one account, Mumbai, PADR-104): the API, the
worker, the web app and the operator console on one server, PostgreSQL 18 on RDS. It is for Magnum's own use first. All 11 local proofs (A1 to A11) are PARTIAL: their open gaps are tied to a later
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
| M12 Public API | Published API docs, partner change feed, signed webhooks, sandbox tenant per partner; safe restore, move and deletion of a business | Closed 2026-12-24. Released with the tag `release/M12` | see the tag |
| M13 Import tooling | Bulk import, including the Ledsak data of the first clinic. An import must leave out people who were erased, with a test, before it is released (M12-02f-F4) | Not started | — |
| M14 AI features | Staff assist and patient assistant, built and switched off by default | Not started | — |
| M15 Operations readiness | AWS monitoring, alarms, runbooks, Terraform, the AWS proofs B1 to B13 | Part 1 (first empty, safe environment) started 2026-12-26: `docs/build/TASKS-M15.md`; merged into `main`: #353, #354 and #357 (2026-12-26). The three container images (B1) are built and tried on a Mac, open: the RDS certificate checksum (owner) and the image scan; A1 (database roles, erasure key check) and C4 (worker pools) are built; C1 to C3 (secrets and files on AWS, an end date for export files) are built, not switched on; the table owner's database login now has its own password; the setup files for AWS (`infra/`) are written, reviewed and in `main` (#355, the owner's yes on 2026-12-26). **2026-12-30: the starter (`infra/envs/starter`, PADR-104) is applied**: one server (m6g.medium) running the four programs on ECS, RDS PostgreSQL 18 (one zone, 35 days of backups), HTTPS by Caddy, alarms by e-mail. The bootstrap ran with the real RDS master user (database and roles made), the 106 migrations ran, the first owner of the operator console exists. B1: the RDS certificate checksum is recorded (two downloads, same result) and the images are scanned (0 fixable high or critical findings before each push). **2027-01-01, deployed from `m15-delete` @ `de8dc3de` (image `de8dc3dea63f`, migration 000111 ran, schema 111):** WhatsApp photos, voice notes, videos and files are saved and shown in the chat, the Lead log shows Meta ad names (ids if Meta refuses them) and links erased or "already here" leads correctly, People shows Cancel invite only where an invite waits, the inbox warns when a Location has no sending number and hides the website visitor id; 16 touched test files (340 tests) passed; not in `main` yet. **2027-01-02, on branch `m15-ix-c-web` (not deployed, not in `main`):** the Gallabox-style inbox groups B and C: internal notes with @mentions, quick replies, sending photos and files (migration 000115), and AI in the inbox with each business's own AI keys, a model per job and the automatic reply inside the safety rules (migration 000116, schema 116). Reviews done and fixed. **2027-01-02: live and in `main` at schema 116** (PR #368 merged, `1268800c`). **M15-L6, live on AWS from `m15-leadlog-v2` @ `a7456598` (2027-01-02, PR #369, no migration):** the Lead log lists everything that came in like an API log, with the UTM values, the HTTP code and a "Log details" view; no migration. The isolation and UI review fixes are in, and the "Log details" sheet is no longer cut off at the bottom. Waiting for the owner: the DNS records at the domain's registrar, the alarm e-mail confirmation, the e-mail address check of AWS mail | — |
| M16 Ads | UTM values and click ids saved with each lead, one incoming webhook for any website, a side menu that shows Automations, Ads, Products, Team and Developers instead of hiding them in Settings, a flexible automation builder with Setups, campaign reports; then lead results back to Meta, WhatsApp ads and Google | All tasks done, in `main` (`docs/status/M16-CLOSE.md`): #348, #350, #351, #356, #359; two independent reviews. Released 2026-12-26 (`release/M16`, `0833b2d6`, full run 51949957256 green, browser tests included). Nothing was sent to a real Google or Meta | — |
| M17 Operator console | Our own admin panel: e-mail code + app code sign-in with owner, support and billing roles; all businesses in one list; create, plan, bill, suspend, reactivate, put in maintenance and close businesses; Razorpay and Stripe (off until switched on); staff user help; support access and the founder look; system health; platform and e-mail settings; notices; our team's activity log. Every `tools/ops` command used in normal work has a panel action; the restore and move loads and connecting Unite stay terminal commands (owner, 2026-12-27) | All 24 tasks done; in `main` by #364; migrations 000100-000106, schema 106; the whole-milestone isolation re-check passed; close note `docs/status/M17-CLOSE.md`. Released 2026-12-28 (`release/M17`, `7012d8f9`, full run 52225326116 green, browser tests included). Payments tested on simulated Razorpay and Stripe answers only. Not deployed | 2026-12-28 |

Numbering: the owner reused the name M9 on 2026-12-07, so every milestone after it in the original plan
(`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §4) moved down by one: the plan's M10 is now M11, and so on.
Two UI tracks (UI0, UI1) and the Stage 17 foundation ran beside these and are merged.

## Last milestone: M17 Operator console (released 2026-12-28)

A separate, locked panel for our own team, on its own address. Task file: `docs/build/TASKS-M17.md`; close note
`docs/status/M17-CLOSE.md`. All tasks are built on one milestone branch, `m17-operator-console` (owner, 2026-12-26), merged
into `main` once by #364 and released 2026-12-28 (`prod` and `release/M17` at `7012d8f9`). The first free migration number
is 000107. Next milestone: M13 Import tooling (no task file yet: `/plan-milestone M13`); M15 part 1 goes on beside it.

| Task | What it does | Status |
|---|---|---|
| M17-01 | Own-words check and the decision records (PADR-102, amendments to PADR-023, 091, 097) | Done 2026-12-26; the own-words check was asked at the close and scored 1/4 |
| M17-02 | Operator accounts, sessions and the add-only activity log | Done 2026-12-26 (migration 000100) |
| M17-03, 04 | Sign-in with the e-mail code and the app code; the `/ops/v1` base with one role check and one log helper | Done 2026-12-26 |
| M17-05 | The console web app `apps/ops` | Done 2026-12-26; size limits by the owner 2026-12-27: first load 206.7 of 215 kB, all JavaScript 251.8 of 300 kB |
| M17-06, 07 | Business list and page; create a business, a test business, resend the invite | Done 2026-12-26 |
| M17-08, 09, 10 | Plans and limits; suspend, reactivate, extend, maintenance, "Needs a decision"; close an account, the light move steps | Done 2026-12-26 (migration 000105) |
| M17-11 to 14 | Billing in the panel; Razorpay and Stripe links and renewal; Pay now in the CRM | Done 2026-12-26 (migration 000101); tested on simulated provider answers |
| M17-15, 18 | People; our team and the activity log | Done 2026-12-26 (migration 000102) |
| M17-16, 17 | Support access the business approves; the founder look (since 2026-12-27 it also shows customers, leads, messages and appointments, read-only; `05f` §53) | Done 2026-12-26 (migration 000104); look template widened 2026-12-27 |
| M17-19 | System health | Done 2026-12-26 |
| M17-20, 21 | Platform settings, Maintenance, E-mail | Done 2026-12-26 (migration 000103) |
| M17-22 | Notices to businesses | Done 2026-12-27 (migration 000106) |
| M17-23 | Security and isolation review | Done 2026-12-27; the re-check passed, no open high or medium finding |
| M17-24 | Exit | Done 2026-12-28: full run 52225326116 green (4 browser shards), #364 merged, `release/M17`; own-words check 1/4 |

M16, released 2026-12-26: task file `docs/build/TASKS-M16.md`, close note `docs/status/M16-CLOSE.md`.
M12, the last closed milestone: task file `docs/build/TASKS-M12.md`, close note `docs/status/M12-CLOSE.md` (what was built, what is not proven, every follow-up with its date).
Before it: M11, `docs/build/TASKS-M11.md` and `docs/status/M11-CLOSE.md`.

## What is pending

The code for M1 to M12 is finished, but the product is not live: going live needs AWS, live vendor tests and the
owner's settings.

| Pending item | Why it matters | Who acts |
|---|---|---|
| Note to businesses with active "new lead" automations (M16-01a, repaired 2026-12-23) | After the release these automations also start for Meta and website leads, so staff get more tasks and notices. Text: `docs/runbooks/note-new-lead-automations.md`. Until 2026-12-24 this page said "before the release". The release is only a mark in git and nothing runs yet, so we propose: before the first deployment. **Open question to the owner** (item 23 in the M12 task file) | Owner, before the first deployment (proposed) |
| M16: Google sign-in verification, Meta business verification and app | Outside approval can take weeks; sending results stays off without it | Owner |
| M11 deploy notes: signup cap 0 (`CRM_SIGNUP_DAILY_CAP=0`) until no old copy runs; role bootstrap before migrate. All steps in order: `docs/runbooks/deploy-release.md` (never tried on AWS) | A wrong order breaks signup or the migration | Owner, at deployment |
| No move, restore or deletion of a real clinic yet | The clinic export is complete since M12-06b. A late change is no longer missed since M12-02d, and an erasure no longer since M12-02f. The second run of a move ends within the time limit since M12-06a-F1. How long a move takes in production is not measured | Operator, before the first move |
| Erasing a person leaves their raw WhatsApp messages in the incoming store | Built (M12-21, done). After the deployment, when no old copy of the app runs, run `npm run ops:clear-erased-messages` once for people erased earlier | Operator, after the deployment |
| A restore can put two visits at one time, without the overbooking permission (M12-06a; exception to proof A8) | It happens only when a lost visit comes back and its time was given away. Both visits are real, so it is kept, marked and listed. Recommended: accept | Owner |
| Two acceptance criteria of M12-06a have other words than planned | The task file shows the old and the new words and why. Recommended: accept | Owner |
| After a lost Unite connection, a new one made by hand can bring the visits of the last 30 days twice (M12-06b) | No patient gets a message by it, but the visit numbers are too high. The operator has a safe way. Recommended: Settings warns before such a connection is bound, and lets the business go on (item 17 in the task file) | Owner, then build |
| The written note of an emergency access is not in the export | It can hold health information, so it is named as left out before a clinic is deleted. Recommended: accept | Owner |
| May an erased person be entered again on purpose (item 16 in the task file; blocks only a partner whose program may add customers) | Today anybody who may add a customer can do it and is told nothing. Recommended: staff yes, with a warning that does not block; partner programs no | Owner, then build |
| May the job that deletes the rest of an erased person's data also run in maintenance and while a business is being deleted (item 20 in the task file; does not block) | Today it waits, so a move can need one more opening of the old clinic. Recommended: yes; it changes PADR-100 | Owner, then build |
| How long to keep raw Meta lead ads and website form entries | WhatsApp messages are cleared after 30 days (owner, 2026-12-22); these two are kept for good today. Recommended: 30 days | Owner |
| First partner, public address for the API docs, production secret store | Webhooks cannot run in production without the secret store, and no clinic can be deleted there: the deletion is refused, because nobody could say whether a key stays behind (M12-06c; owner list, item 22). The operator's command must use the same store as the API and the worker: with another one it reports 0 and nobody notices | Owner |
| Give older clinics and sandboxes the role "Partner program" | Run `tools/ops/backfill-role-templates.ts` once, dry run first (`docs/runbooks/partner-sandbox.md` section 6) | Operator, after the deployment |
| May a partner see Deals and tasks, and may a program ever see sensitive, health or clinical fields? | Both are closed today by the coordinator's choice, not the owner's. Recommended: keep the second closed for good; open the first when amounts and free text have rights of their own | Owner |
| The patient's name in a list of conversations, for partners | A rename is not told in the change feed, so a partner that saves the name keeps the old one. The guide warns, and our sample does not save it. Recommended: leave it so until a partner needs the name there (`docs/build/TASKS-M12.md`, "Needs the owner's yes", item 9) | Owner |
| Older businesses do not have `tracking.manage` yet | New businesses get it in Clinic admin and Marketing; older ones only through the operator's backfill (runbook step B11a), or nobody there can open the tracking settings or fill older leads | Operator, after the deployment |
| Call limits per plan are not built; plan 2's higher number is used nowhere | Build it or take the number out of the plan | Owner |
| Confirm the limit of 10 new clinics per internet address a day | The builder chose the number | Owner |
| Look at the M17 decision records (`05f` §48-§53, STAGE17 items 151-158; PADR-103 in §52 and amendment 2 to PADR-023 in §53 were accepted by the owner on 2026-12-27) and the items in `docs/status/M17-CLOSE.md` section 5 | They write down the owner's answers of 2026-12-26 and 2026-12-27 in full. Two warnings stand in them: a stolen founder account can read every business's customers unseen (no alert to the other owners, by the owner's choice), and one owner alone can close a business or change live payment keys. Whether contracts must mention the founder look is for the legal team | Owner |
| S3 files adapter | Export, restore and offboarding work only in development until it exists | Owner (AWS) |
| AWS: from the starter to the full design | The starter (PADR-104) runs in one account, one zone, one server; the full design (four accounts, Multi-AZ, copies in Hyderabad, load balancer and WAF) comes on its triggers (PADR-104). A deploy stops the API for 10 to 30 seconds | Owner, on the triggers |
| Starter: three steps of the owner | The 4 NS records of the CRM's name at the domain's registrar (no HTTPS and no web address before), the confirmation link of the alarm e-mail, the verification link of AWS mail (SES sandbox: mail goes only to checked addresses until AWS gives production access) | Owner |
| Indexes after the first deployment | Until now an index is made inside an ordinary migration, because nothing is live. Once a release is live, an index on a growing table gets its own no-transaction migration with `create index concurrently` (rule in migration 000043) | Build, from the first deployment on |
| AWS proofs B1 to B13 | All NOT RUN: they need the AWS accounts (planned in M15) | Owner, then build |
| Live Unite proofs (Q-046 B) | Unite sync is proven only on the simulator; required before go-live | Owner |
| Writing to Unite stays switched off (`writesEnabled`) until M12-28-F1 is done | A change a worker already holds could still reach Unite after a clinic is closed or put in maintenance. Do not switch it on for any clinic before that, and not before the live write test agreed with Unite | Build, then owner |
| Live Meta lead ads and a real WhatsApp number | Built and tested on simulators only | Owner |
| Revenue reports (Q-018) | Built but hidden until the Unite finance link is verified | Owner |
| No move of a real clinic with partners' programs before M12-02f-F1 is merged | Nothing tells a partner of the last erasures but a step by hand in the runbook | Build, then operator |
| Go-live settings: SMTP mail, identity keys, service token keys, operator issuers or the operator console address (`CRM_OPS_HOST`), number of proxies | Set at deployment; production refuses to start without them | Owner |
| Settings nobody checks for us: `CRM_DB_IDENTITY_REMOVER_PASSWORD` (never on the API or the workers); `CRM_DB_HOST`, `CRM_DB_NAME` and `CRM_DB_PASSWORD`, which production now requires for the API, the workers and every operator command (M12-29-F2) but cannot tell right from wrong; and the key for the list of erased people (`CRM_ERASURE_FINGERPRINT_KEY`, the same on the API, the workers and the operations host), which production now requires (M12-20-F2, built 2026-12-26) but cannot compare between the three | Without the database settings, and without the erasure key, the API and the worker now refuse to start in production. Without the erasure key no customer with an own number or e-mail can be erased: the request fails and nothing is changed. In a business that already erased somebody, new visits, leads and older messages of unknown people wait until the key is set. Set it before the first start and never change it later: with a wrong one an erased person could come back unseen. An alarm on `fingerprint_key_missing` is needed too | Owner and operator, at deployment |
| The keys kept outside the backups | Backups are on in the starter (35 days, RDS). The keys are in no database backup: one copy waits in a file only the owner can read on the owner's Mac, to be moved into a password manager and the file deleted | Owner |
| Two privacy repairs before the first deployment: M12-06b-F1 (a visit type text from Unite stays after an erasure; built 2026-12-26, its grant in migration 000097) and M12-06b-F2 (two businesses could find shared customers in their exports; built 2026-12-26, a key per business) | The first deployment serves the first real business | Build |
| Three choices to confirm (items 25 to 27 in the M12 task file; do not block) | Dashboards of webhooks and feed move to M15; two people can overwrite each other when they change a visitor of a booking; one line of the API text has no test. Recommended: yes to all three | Owner |
| After a business was moved: never back to a build below schema 81 | Older code does not see the copied list of erased people | Operator |
| Network rules for the webhook worker | It must not reach our own network, and needs its own outgoing IP address (STAGE17 item 93); before webhooks run on AWS | Owner (AWS) |
| M17: Razorpay and Stripe in their real test modes | Payments were tested on simulated provider answers only. Needs test keys and a public callback address | Owner (keys, AWS), then build, before the first deployment |
| M17: production settings drop `CRM_OPERATOR_ISSUERS` when `CRM_OPS_HOST` is added; the console address's internet-address limit on | Production refuses both settings together; without the address limit someone can lock an operator out | Owner (infra, M15) |
| First real WhatsApp photo or voice note, first real Meta lead | Gallabox does not document its incoming media shape, and Meta's ad name fields were not tried live; until then both are unverified (a failed download still shows "Photo" or "File") | Owner (send one), then build if it differs |
| `ai.reply_log` on the `NO_UPDATE` list in `tools/checks/db-catalog.ts` | The AI log must never be rewritten; the check list is the owner's area | Owner |
| The export carries the AI set-up and the "Sent by AI" marks | Today they are on the not-exported list (`ai_assistant`), so a restore loses the "Sent by AI" marks | Build |
| Template dialog: the `buttonValues` shape, the Media and Advanced tabs; UI review points L4 and L9 | Not confirmed or not built yet | Build |
| UI review with screenshots of the chat media and the inbox fixes | The review of 2027-01-01 read the code only | Build |
| Web bundle size | All pages together: 758.66 of the 760 kB limit in `apps/web/package.json` after the template dialog follow-up (full: the next screen must group or lazy-load pages). First load: about 94 of 170 kB | Build |

All 11 local proofs (A1 to A11) are PARTIAL. Each open gap is tied to a later milestone or to AWS; none is an
unowned failure. Details: `docs/status/PROOFS.md`.

## What comes next

1. The release of M12: the last full run (all checks, browser tests, secret scan of every branch) is made by hand on this close commit; its number stands in the text of the tag `release/M12`. Without a green one there is no tag.
2. After M16 (released 2026-12-26): the real Google and Meta approvals and accounts, and the open points in `docs/status/M16-CLOSE.md`.
3. After M17 (released 2026-12-28): the real Razorpay and Stripe test modes, the Terraform change for `CRM_OPS_HOST`, and the other follow-ups in `docs/status/M17-CLOSE.md`. Next milestone: M13 Import tooling (plan it first).
4. The bootstrap with the RDS master user is done for real in the starter (2026-12-30: database and roles made). Still: the two privacy repairs M12-06b-F1 and -F2 (table above). No start without the erasure key (M12-20-F2) is built.
5. M15 is live and in `main` at schema 116 (2027-01-02, PR #368). M15-L6 (the Lead log) is live from `a7456598` and merged by PR #369. Earlier M15 steps, where still open: push `m15-delete` and open its pull request (the owner approves the oasdiff lines), merge PR #367 and then `m15-delete` into `main`, `npm run branches:ready` and branch retention; then the small follow-ups in `docs/build/TASKS-M15.md`; the UI redesign comes last.
6. Owner: still open: how long to keep raw Meta lead and website form entries, and the owner items in the table above.
7. Owner, in parallel: AWS accounts, live Unite and Meta access, and the go-live settings, so M15 and go-live are not held up.

## How to update this file

- **A task is merged:** change its row in the current-milestone table, the counts in the summary and that section's
  first lines, the pending table, "What comes next", and the "Last updated" line.
- **A milestone closes:** set its row to Released with the date of its `release/Mx` tag, replace the current-milestone
  section with the next milestone's task list, and update the summary counts.
- **Something new is pending or settled** (an owner decision, a live proof, a deployment): add or remove its row in
  the pending table.
- Keep it short and in plain words. Detail belongs in the task file, `STAGE17.md` and `PROOFS.md`.
