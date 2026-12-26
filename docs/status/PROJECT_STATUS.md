# Project status — CRM platform

Last updated: 2026-12-27 (M17-23 security and isolation review, build part: no business records reach an operator outside a look, fixes from the milestone audit in; M17-22 built: notices from our team to businesses, a banner in the CRM; M17-19 built: System health in the panel, counts and ages only; M17-15/18 built: People, Our team and the activity log, migration 000102; M17-06/07 built: the business list, the business page and creating businesses in the panel; M17-03/04 on the M17 branch: our team's sign-in to the operator console and the /ops/v1 base with roles and log; M17-01: the operator console decisions are recorded; M16 released: `prod` and tag `release/M16`; M15 has #353, #354, #357 and #355 in `main`, nothing on AWS).

This is the one-page, plain-words view of where the whole project stands: which milestones exist, what each one does,
what is done and what is pending. **Every agent updates this file whenever a task, a follow-up or a milestone is
completed, in the same change as the work** (rule in `AGENTS.md`, "Working rules"). Facts come from git (`git log`,
`git tag -l 'release/*'`, `gh pr list`), not from memory. Detail lives in the task files (`docs/build/`),
`docs/status/STAGE17.md` and `docs/status/PROOFS.md`; this file only summarises them.

## Summary

**12 of 15 milestones are built (M1 to M12, plus the M10.1 follow-ups).** M1 to M11 are released to `prod`; M12 is closed and is released with the tag `release/M12`, after one last green full run.
M16 (ads) is released; part 1 of M15 (the first empty environment on AWS) started beside it on 2026-12-26 and its first part is in `main` (#353); then M13; M14 when wanted.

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
| M12 Public API | Published API docs, partner change feed, signed webhooks, sandbox tenant per partner; safe restore, move and deletion of a business | Closed 2026-12-24. Released with the tag `release/M12` | see the tag |
| M13 Import tooling | Bulk import, including the Ledsak data of the first clinic. An import must leave out people who were erased, with a test, before it is released (M12-02f-F4) | Not started | — |
| M14 AI features | Staff assist and patient assistant, built and switched off by default | Not started | — |
| M15 Operations readiness | AWS monitoring, alarms, runbooks, Terraform, the AWS proofs B1 to B13 | Part 1 (first empty, safe environment) started 2026-12-26: `docs/build/TASKS-M15.md`; merged into `main`: #353, #354 and #357 (2026-12-26). The three container images (B1) are built and tried on a Mac, open: the RDS certificate checksum (owner) and the image scan; A1 (database roles, erasure key check) and C4 (worker pools) are built; C1 to C3 (secrets and files on AWS, an end date for export files) are built, not switched on; the table owner's database login now has its own password; the setup files for AWS (`infra/`) are written, reviewed and in `main` (#355, the owner's yes on 2026-12-26), not applied. Nothing on AWS yet | — |
| M16 Ads | UTM values and click ids saved with each lead, one incoming webhook for any website, a side menu that shows Automations, Ads, Products, Team and Developers instead of hiding them in Settings, a flexible automation builder with Setups, campaign reports; then lead results back to Meta, WhatsApp ads and Google | All tasks done, in `main` (`docs/status/M16-CLOSE.md`): #348, #350, #351, #356, #359; two independent reviews. Released 2026-12-26 (`release/M16`, `0833b2d6`, full run 51949957256 green, browser tests included). Nothing was sent to a real Google or Meta | — |
| M17 Operator console | Our own admin panel: e-mail code + app code sign-in with owner, support and billing roles; all businesses in one list; create, plan, bill, suspend, close, restore and move businesses; Razorpay and Stripe (off until switched on); staff user help; founder look; system health; platform and e-mail settings; notices; our team's activity log. Every `tools/ops` command moves into the panel | Planned and approved 2026-12-26: `docs/build/TASKS-M17.md` (24 tasks). M17-23 (2026-12-27, build part, reviews pending): tests that an operator never sees a business's customers outside a look, an isolation check over all new tables, a privacy pass with nothing to fix, and the audit's fixes (views end when an operator's role changes, payment rows always tied to their business, a bounded wait in the bundle write). M17-01 done 2026-12-26: PADR-102 and the amendments to PADR-023, PADR-091 and PADR-097 recorded (`05f` §48-§51; closes Q-052). On the M17 branch (not yet in `main`): M17-02 operator accounts, sessions and the add-only log (migration 000100); M17-03 sign-in with the e-mail code and the app code every time, its own cookie, 30 minutes idle and 8 hours at most, limits on guessing; M17-04 the `/ops/v1` base on its own address, one role check and one log helper. Built 2026-12-26 on `m17-06-businesses` (in review): M17-06 the list of all businesses with filters, search and paging, and a page per business (facts and counts only, no customers); M17-07 New business and New test business from the panel, using the same functions as the commands, plus resending the first admin's invite. Built 2026-12-26 on `m17-11-billing-panel` (in review): M17-11 bundles, payments and corrections from the panel with a dry run first, using the same functions as the commands (one invoice number sequence), invoice lists per business and for all; the panel side of M17-12/13 (Platform → Payments with keys and on/off for the owner, provider per business, payment links, the renewal switch, payment issues); M17-14 Pay now and the automatic-renewal switch in the CRM's Billing screen for the new permission `billing.pay`. Never tried on real Razorpay or Stripe. M17-15 People (find a staff user by their full address, reset their second factor, sign them out everywhere, block or allow sign-in) and M17-18 Our team (invite with a 7-day expiry and resend, role, disable, reset an authenticator; the last active owner is kept) and the activity log with filters and a CSV download (migration 000102); M17-20/M17-21 (branch `m17-20-platform`): Platform settings (sign-up limit, app keys saved into the locked safe and never shown back, a business's ad-result switches), the Maintenance page (each `tools/ops` command with a preview, then a run, all in the activity log) and the E-mail page (sender, test send, system e-mail previews, delivery counts, lookup of one whole address) (migration 000103). Built 2026-12-26 on `m17-19-system-health`: M17-19 System health, the counts and ages of failed and stuck background tasks, failing partner deliveries, broken WhatsApp, Meta, Google and Unite connections and held messages, per business and in total, for owner and support (never a customer, a message or an error text). Built 2026-12-26 on `m17-16-access-look`: M17-16 support access the business approves and M17-17 the founder look (owners only, the app code each time), both opening the business read-only in a new window with a banner; nothing can be changed, exported or sent; each look read is logged first; the business sees no trace of a look. Reviews passed; migration 000104 M17-08/09/10 (branch `m17-08-business-actions`, migration 000105): a business's plan and limits and a plan editor for the owner; suspend, reactivate, extend and maintenance with a preview, the "Needs a decision" list and a daily mail to the owners (nothing changes by itself on the decision day); close an account step by step and the light move steps (the big restore and move loads stay commands). Built 2026-12-27 on `m17-22-notices` (reviews done, migration 000106): M17-22 notices to businesses: owner and support write a plain-text notice with a start and end for every business, some plans, some countries or chosen businesses, see how many businesses it reaches, change or end it early; the CRM shows it as a small banner to those businesses only, each person can dismiss it, and the admins can get it once by e-mail. | — |

Numbering: the owner reused the name M9 on 2026-12-07, so every milestone after it in the original plan
(`docs/knowledge/claude/14_CRM_LAUNCH_BUILD_PLAN.md` §4) moved down by one: the plan's M10 is now M11, and so on.
Two UI tracks (UI0, UI1) and the Stage 17 foundation ran beside these and are merged.

## Current milestone: M16 Ads (plan approved 2026-12-23)

UTM values and click ids are saved with each lead, automations become one flexible builder, and later lead results can go back to Meta and Google. Task file: `docs/build/TASKS-M16.md`.
The first free migration number is 000100. M16's tasks are done; what is unproven, not built and needed from the owner is in `docs/status/M16-CLOSE.md`.

| Task | What it does | Status |
|---|---|---|
| M16-01 | Own-words check, and the facts about Google and Meta read again | Done 2026-12-24 (#300) |
| M16-01a | Repair: a lead from outside starts automations and counts in reports | Done 2026-12-23 (#288) |
| M16-02 | The visit of a lead is stored (UTM values, click ids, page) | Done 2026-12-24 (#303) |
| M16-03a | URL values, what they mean, and rules for the source | Done 2026-12-24 (#305 and part 2). Used from M16-04 and M16-05 on, which bring the visit |
| M16-03b | The settings for URL values and source rules | Done: the settings routes and visit of a lead (2026-12-24), values without a mapping and filling older leads (2026-12-25), the screen (2026-12-26) |
| M16-04 | The tracking script and our forms | Done 2026-12-24 (#309 and part 2). The website list, where a business copies its script line, comes with M16-07 |
| M16-05 | One incoming webhook for any website or tool | Done 2026-12-25 (the storage, receiving leads, the settings and the list of stuck leads). Its screen comes with M16-07; until then only through the API |
| M16-06 | WhatsApp: the ad click is joined to the lead | Done 2026-12-25 (the button on the website adds a short code; a message with it gets its click and campaign, and so does the lead; staff can link a chat to a lead; click ids deleted after 90 days). A test on real phones belongs to going live |
| M16-07a | Side menu with the work areas | Done 2026-12-24 (#301) |
| M16-07 | Screens for tracking and webhooks | Done 2026-12-26: Websites, URL values, incoming webhooks, Meaning of values, values waiting for a meaning and filling older leads |
| M16-08a1 | The engine reads and checks automations with several Setups | Done 2026-12-24 (#302) |
| M16-08a2 | The engine runs the Setups of an automation in order, each once | Done 2026-12-26 (the engine; reminders, restore and reports; publishing several Setups, #341) |
| M16-08b | Automations: conditions on every ordinary field of the lead, customer and visit | Done 2026-12-26 (the ordinary fields, custom fields, typed values; URL values such as UTM Source, and whether there is a click id) |
| M16-08c | Automations: actions that change the lead | Done 2026-12-26 (set a field, the stage, the Location, assign to a named person, start on a stage change; copy a URL value or click id; "Working source"; the warning row on the screen) |
| M16-08d, 08e | Done 2026-12-26: the new builder screen, several Setups, "Try it", run history per Setup, four examples, "used by" before retiring |
| M16-08f | Automations that answer a new lead with a message | Done 2026-12-26, in `main`: the limit per phone number, how each new lead came in, the message action for leads and customers, the example "Answer a new lead", its screen. A reminder or confirmation of a visit is not sent more than 24 hours late (owner item 149) |
| M16-09 | Campaign report | Done 2026-12-25 (the numbers; the report on the Reports page, the "Qualified" switch on stages and the website visit on the lead page) |
| M16-10 | Done 2026-12-26: the end-to-end test, the chat-link repair, the proofs again and the independent review |
| M16-16 | What campaigns cost (typed by the business; optional part, included at the owner's word of 2026-12-26) | Done 2026-12-26, server and screen, in `main` |
| M16-17 | Repair: texts in the finished web app showed raw codes instead of counts and names | Done 2026-12-25 |
| M16-11a | A customer's yes or no to sharing results with ad platforms | Part 1 of 2 (the server) done 2026-12-25; part 2 (the section on the customer's page and the choice in the form map) done 2026-12-26 |
| M16-11b | Which lead results go to which ad platform, and one record per result | Done 2026-12-25: the rules, the record, and events fill the record. Sending follows in M16-12a |
| M16 C0 | Where the connections to Meta and Google are kept (the token stays in the secret store) | Done 2026-12-25; the screen to connect follows in M16-12b |
| M16-12a, 12b | The sending engine and its screens (off by default) | 12a done 2026-12-26: the sender with its limits, emergency stop and notices, on the simulator only; 12b part 1 (the routes behind the screens) done 2026-12-26; 12b part 2 (the pages Connections, What is sent and Log) done 2026-12-26 after two design reviews |
| M16-13a to 13c | Results to Meta | 13a, 13b (WhatsApp ads) and 13c (website leads) done 2026-12-26, audit safe; connected to the product, tested on a made-up Meta only; calls to the real Meta happen in production only. Still open, only a real Meta account can show it: that Meta takes and counts these events as expected |
| M16-14a to 14c | Done 2026-12-26, tested on a made-up Google only: sign-in and the Google card, sending, the lists of accounts and conversion actions |
| M16-15 | Done 2026-12-26: the Meta and Google paths end to end on made-up platforms, the browser run, `M16-CLOSE.md`, the reviews. Released 2026-12-26 |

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
| Look at the four M17 decision records (`05f` §48-§51, STAGE17 items 151-154) | They write down the owner's answers of 2026-12-26 in full. Two warnings stand in them: a stolen founder account can read every business unseen (no alert to the other owners, by the owner's choice), and one owner alone can close a business or change live payment keys. Whether contracts must mention the founder look is for the legal team | Owner |
| S3 files adapter | Export, restore and offboarding work only in development until it exists | Owner (AWS) |
| AWS accounts and the first deployment | Nothing runs on AWS yet; `prod` is only a git marker | Owner |
| The database roles on AWS | The database user AWS gives us has fewer rights than ours here. Tried with a stand-in user on a container, not on AWS: the command that makes the roles stops half-way. To be solved before the first deployment (M12-29) | Build, with the AWS accounts |
| Indexes after the first deployment | Until now an index is made inside an ordinary migration, because nothing is live. Once a release is live, an index on a growing table gets its own no-transaction migration with `create index concurrently` (rule in migration 000043) | Build, from the first deployment on |
| AWS proofs B1 to B13 | All NOT RUN: they need the AWS accounts (planned in M15) | Owner, then build |
| Live Unite proofs (Q-046 B) | Unite sync is proven only on the simulator; required before go-live | Owner |
| Writing to Unite stays switched off (`writesEnabled`) until M12-28-F1 is done | A change a worker already holds could still reach Unite after a clinic is closed or put in maintenance. Do not switch it on for any clinic before that, and not before the live write test agreed with Unite | Build, then owner |
| Live Meta lead ads and a real WhatsApp number | Built and tested on simulators only | Owner |
| Revenue reports (Q-018) | Built but hidden until the Unite finance link is verified | Owner |
| No move of a real clinic with partners' programs before M12-02f-F1 is merged | Nothing tells a partner of the last erasures but a step by hand in the runbook | Build, then operator |
| Go-live settings: SMTP mail, identity keys, service token keys, operator issuers or the operator console address (`CRM_OPS_HOST`), number of proxies | Set at deployment; production refuses to start without them | Owner |
| Settings nobody checks for us: `CRM_DB_IDENTITY_REMOVER_PASSWORD` (never on the API or the workers); `CRM_DB_HOST`, `CRM_DB_NAME` and `CRM_DB_PASSWORD`, which production now requires for the API, the workers and every operator command (M12-29-F2) but cannot tell right from wrong; and the key for the list of erased people (`CRM_ERASURE_FINGERPRINT_KEY`, the same on the API, the workers and the operations host), which production now requires (M12-20-F2, built 2026-12-26) but cannot compare between the three | Without the database settings, and without the erasure key, the API and the worker now refuse to start in production. Without the erasure key no customer with an own number or e-mail can be erased: the request fails and nothing is changed. In a business that already erased somebody, new visits, leads and older messages of unknown people wait until the key is set. Set it before the first start and never change it later: with a wrong one an erased person could come back unseen. An alarm on `fingerprint_key_missing` is needed too | Owner and operator, at deployment |
| Backups on, one finished before the first business is made, and the keys kept outside them | The keys are in no database backup. Without them a backup cannot be used in full. Who keeps them is not decided | Owner, at deployment |
| Two privacy repairs before the first deployment: M12-06b-F1 (a visit type text from Unite stays after an erasure; built 2026-12-26, its grant in migration 000097) and M12-06b-F2 (two businesses could find shared customers in their exports; built 2026-12-26, a key per business) | The first deployment serves the first real business | Build |
| Three choices to confirm (items 25 to 27 in the M12 task file; do not block) | Dashboards of webhooks and feed move to M15; two people can overwrite each other when they change a visitor of a booking; one line of the API text has no test. Recommended: yes to all three | Owner |
| After a business was moved: never back to a build below schema 81 | Older code does not see the copied list of erased people | Operator |
| Network rules for the webhook worker | It must not reach our own network, and needs its own outgoing IP address (STAGE17 item 93); before webhooks run on AWS | Owner (AWS) |
| Web bundle size | All pages together: limit 700 kB (raised by the owner from 600 kB on 2026-12-25 for the M16 screens, M16 decision 5). First load: about 93 of 170 kB, limit unchanged | Build |

All 11 local proofs (A1 to A11) are PARTIAL. Each open gap is tied to a later milestone or to AWS; none is an
unowned failure. Details: `docs/status/PROOFS.md`.

## What comes next

1. The release of M12: the last full run (all checks, browser tests, secret scan of every branch) is made by hand on this close commit; its number stands in the text of the tag `release/M12`. Without a green one there is no tag.
2. After M16 (released 2026-12-26): the real Google and Meta approvals and accounts, and the open points in `docs/status/M16-CLOSE.md`.
3. Before the first deployment: the dry run of the bootstrap on an empty RDS test database (M12-29-F2 is built: it works with a master user without superuser on PostgreSQL 18 here; only RDS itself is not tried), and the two privacy repairs M12-06b-F1 and -F2 (table above). No start without the erasure key (M12-20-F2) is built.
4. Owner: still open: how long to keep raw Meta lead and website form entries, and the owner items in the table above.
5. Owner, in parallel: AWS accounts, live Unite and Meta access, and the go-live settings, so M15 and go-live are not held up.

## How to update this file

- **A task is merged:** change its row in the current-milestone table, the counts in the summary and that section's
  first lines, the pending table, "What comes next", and the "Last updated" line.
- **A milestone closes:** set its row to Released with the date of its `release/Mx` tag, replace the current-milestone
  section with the next milestone's task list, and update the summary counts.
- **Something new is pending or settled** (an owner decision, a live proof, a deployment): add or remove its row in
  the pending table.
- Keep it short and in plain words. Detail belongs in the task file, `STAGE17.md` and `PROOFS.md`.
