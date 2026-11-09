# Tasks — M1 Core records (Contact, Company, Inquiry, Deal, Task, Conversation shell)

Status: APPROVED by the owner 2026-11-03 ("go with recommended"); active task file. Drafted 2026-11-03. Source: claude/14 §4 M1 (lines 116-119),
`docs/claude-code/MASTER_PROMPTS.md` 153-172, PADR-073 (`docs/decisions/05f_CRM_DECISIONS_STAGE17-.md` 407-476).
Format follows `docs/build/TASKS-S17.md`. One task = one session = one branch from the latest `main`.

## Owner decisions — all answered 2026-11-03 (recorded in 05f §7)

Nothing is open for M1. The answers that shape M1 tasks:

| # | Decision | Answer | Used in |
|---|---|---|---|
| 1 | PADR-073 M1 entry rule | Accepted | M1 starts |
| 2 | Staff invite e-mail (closes A2 C3) | Built in M1 | M1-16 |
| 3 | PADR-069, 070, 071, 072 | Accepted (PADR-071 heading fixed) | all |
| 4 | `crm_router` allowlist (A1); A6 criterion-8 check stays a test | Approved both | — |
| 5 | A4 h: engine acts as the system at delivery | Yes | M6 |
| 6 | Q-056 staff-UI languages | English at launch, i18n- and RTL-ready and tested | M1-18 |
| 7 | Product Catalogue, IP Restrictions | M9 | not M1 |
| 8 | Skill and prompt wording to match PADR-073 | Done 2026-11-03 | — |
| 9 | Four-level navigation framework first | Yes | M1-18 |
| 10 | Generic UI labels (Contacts, Companies, Leads, Deals, Activities); API names stay core names | Yes | M1-18 |
| 11 | Opt-out append-only for the app role | Yes | M1-04 |
| 12 | PostgreSQL 18 only; repo rule for the one locking occupancy writer; repo-rules message fix | Yes | M1-02b |
| 13 | Second factor (passkey, TOTP fallback) for tenant admins and operator access | Yes, before go-live, with M9 | not M1 |

Facts the owner must supply: none for M1. Owner actions for later milestones are in 05f §7.3.

## Rules for every M1 task

- Use `/new-tenant-table` for every table. Tables get the standard RLS policy, an isolation test and an A1 entry.
- Every record write also writes the change feed (closes A5 gap 1 as each module lands) and the audit trail.
- Not-yours, unknown and malformed ids answer the same 404. A merged record answers 301/409 and an erased one 410.
- Phones and dates come only from the locale component. No personal data in logs, URLs or the change feed (IDs and codes only).
- Synthetic data only. Check the existing schema (`src/platform/db/schema.ts`) for a field-definition table before building one.
- After each task: `npm run ci`, update this file, commit (2-3 files per commit, author Seeram Sandeep), no Co-Authored lines.
- Docs are updated once per batch (owner preference). Task status must still match git.

---

## M1-01 Own-words check: domain modeling
Status: waived by the owner 2026-11-04 ("no need to score anything, start implementing"); two checks recorded in STAGE17 as not counted · Depends on: — · gate: own-words Domain modeling (Contact vs Inquiry vs Deal, shared contact points, merge and erasure) · Context: `.claude/skills/own-words-check/SKILL.md`, PADR-014, 028, 029
Steps:
1. Run `/own-words-check` with the topic above. One scenario, options A-D, wait for the owner's letter and one line.
2. Score 0-4 on the owner's own words only, explain, record in the `docs/status/STAGE17.md` checks table.
Acceptance:
- [ ] Score and explanation recorded. The gate for M1-04, M1-07, M1-08 and M1-14 is met (a score below 3 means we re-teach first).
Reviewers: none.

## M1-02 Independent check of the proof labels
Status: done 2026-11-04 (labels applied to 6 of 11 proofs; five fixes listed in PROOFS.md) · Depends on: — · Context: PADR-073 (05f §6, §7), `docs/status/PROOFS.md` "Open gaps and where they close", `docs/build/TASKS-S17.md` S17-27 triage
Done already (2026-11-03, planning session): decisions recorded in 05f §7; STAGE17 and the skill and prompt wording updated; every open gap tied to a task in `PROOFS.md`.
Steps:
1. `independent-reviewer`: for each of A1-A11, check that no "now" gap is left and that each open gap has a task.
2. Apply the label "PARTIAL – criteria met except milestone-bound gaps" only where the reviewer agrees.
Acceptance:
- [x] Reviewer verdict recorded per proof in `PROOFS.md`; `npm run check:repo` passes.
Reviewers: `independent-reviewer`.

## M1-02b Platform clean-ups the owner approved
Status: done (merged to main 2026-11-03) · Depends on: — · Context: 05f §7.1 #16, #19, #20; `tools/dev-setup.ts`, `tools/db/`, `tools/checks/repo-rules.ts`, `src/platform/booking/commands.ts`
Steps:
1. Remove the PostgreSQL 16 allowance and the `uuidv7` stand-in; setup refuses anything older than PostgreSQL 18.
2. Add a repo rule: occupancy rows are written only through the one locking writer; show it catches a deliberate violation.
3. Fix the stale `apps/web/src/config.ts` name in a repo-rules message.
Acceptance:
- [ ] `npm run setup:dev` on PostgreSQL 16 fails with a clear message; on 18 it passes.
- [ ] A direct occupancy write outside `commands.ts` fails `npm run check:repo` (mutation shown); A8 still green.
- [ ] `npm run ci` green.
Reviewers: `isolation-auditor`.

## M1-03 Custom fields: definitions, JSONB values, typed index (PADR-004)
Status: done 2026-11-04 (Claude Code) · Depends on: M1-01 · Context: PADR-004 (05a 140-187), 017, 026, 036 (05c 31-59), 05e §2.3
Steps:
1. Field definition table (platform-owned), types, `searchable` flag, health classification for free text (05b 182).
2. Typed index table for range filters and sorting, per-tenant unique values; a helper that writes values and index in one transaction.
3. Field visibility goes through the one policy enforcement point (`src/platform/policy`). External-owned fields are read-only.
Acceptance:
- [x] A range filter, a sort and a per-tenant unique value work on the typed index; the same value is allowed in two tenants. (`test/custom-fields.test.ts`, 22 tests)
- [x] Hidden fields never appear in values, index results, sort order or errors for a viewer without permission.
- [x] A1 lists the new tables (generic catalog check over the migrated database, plus an explicit FORCE and policy test); a table without the standard policy fails the catalog check.
Isolation cases: another tenant's definition id answers 404; index query never crosses tenants; unique check does not leak existence across tenants.
Built: migration 000014 (schema 14), `src/platform/fields` (definitions, `applyFieldValues`, `queryFieldIndex`, `catalogueFor`), `FieldCatalogue.assertSortable`.
Findings: (1) `queryFieldIndex` checks the field only; the owning module (M1-04/M1-15) must intersect ids with its own record access (Location scope, holds) before returning them. (2) Visibility checks run without a Location, so a user with only Location-scoped grants is refused (safe failure). (3) Classification, permission, uniqueness, erasure class and external owner are fixed at creation (no UPDATE grant). (4) Unique values are stored as a sha256 hash. (5) Purge and erasure of values are not built here (M1-09). (6) `tools/db/after-reset.sql` from M1-02b broke `db:commit` on PostgreSQL 18 (pgcrypto vs the built-in `gen_random_uuid` under `search_path = pg_catalog`); fixed with `set search_path = public`.
Reviewers: `isolation-auditor`, `migration-reviewer` before `db:commit`.

## M1-04 Contact and contact points, shared contact points, consent
Status: done 2026-11-04 (Claude Code); gate waived by the owner · Depends on: M1-01, M1-03 · gate: own-words Domain modeling · Context: PADR-014 (05a 395-432), 028 (05b 277-299), 05e 108, 09 blueprint 208-218
Steps:
1. Contact table and contact points (E.164 through the locale phone component, e-mail). A contact point can belong to several Contacts (shared phone, e.g. a family).
2. Consent and opt-out records per channel, with source and time from the platform clock. Append-only for `crm_app`
   (no UPDATE or DELETE grant; 05f §7.1 #18): a new consent is a new record, never an undone opt-out.
3. Commands (create, update, add and remove contact point) in the Contact module's public `index.ts`.
Acceptance:
- [x] A UAE and an India phone are stored as E.164 and shown in each pack's format; an invalid number is refused.
- [x] A shared phone resolves to all its Contacts; opt-out on a channel stops sends on every Contact sharing it only if the rule says so (test states the rule).
- [x] Each write adds a feed entry (IDs and versions only) and an audit row.
Isolation cases: both tables, every command, feed entries.
Built: migration 000015 (schema 15, schema `contact`), `src/modules/contact` (`index.ts` public interface), `formatPhone` in the locale component, `normalizePhone` reads a `+` number without a default country. 27 tests in `test/contact.test.ts`.
OWNER TO CONFIRM (fills the gap at PADR-035, no document had a rule): consent is per contact point, channel and purpose; each Contact on the point counts on its own (newest record each); ANY opt-out blocks the point for every Contact sharing it; another Contact's opt-in cannot cancel it, only that Contact's own later opt-in; a number-level record (STOP reply, no Contact) is one more voice; a tie goes to opt-out; merged or erased Contacts get no marketing. If you want another rule, it becomes PADR-074.
Findings: (1) use `readContact` (not `getContact`) for anything leaving the system, it cuts custom values by field visibility; M1-05 must use it. (2) A merged or erased Contact answers not found in commands; M1-05 maps it to 301/409/410. (3) crm_app cannot edit a contact point value or delete consent: erasure (M1-08/09) needs its own path. (4) Adding several new points in opposite order in two transactions can deadlock (bulk import must sort `(kind, value)`). (5) Composition root: platform code may not import modules, so Contact routes (M1-05) need a registration point outside `src/platform`.
Reviewers: `isolation-auditor`, `migration-reviewer`.

## M1-05 Contact API and contract tests
Status: done 2026-11-04 (Claude Code) · Depends on: M1-04 · Context: PADR-013 (05a 353-394, 05e §7), 040, 036, `src/platform/http`
Steps:
1. Routes for list, get, create, update with idempotency keys, problem+json errors, snake_case names, field visibility and Location scope.
2. Contract tests including unknown, other-tenant and malformed ids (byte-identical 404), merged (301/409) and erased (410) responses.
Acceptance:
- [x] The A1 API test pattern (`a1-api.test.ts`) is repeated for Contact and passes.
- [x] OpenAPI types regenerate (`api-types.gen.ts`) with no diff left uncommitted.
- [x] Median timing of the 404 cases stays within 5 ms of each other.
Isolation cases: list never holds another tenant's rows; write by the wrong tenant is refused.
Built: `src/modules/contact/routes.ts` (list, get, create, update), permissions `contacts.view` and `contacts.manage`, composition root `src/app/main.ts` (`npm run start:api` now starts it; platform code cannot import modules), problem codes `record_merged` 409, `record_erased` 410, `precondition_failed` 412, `precondition_required` 428, OpenAPI Contacts section (types regenerated), 17 tests in `test/contact-api.test.ts`. Evidence: 404 for foreign, unknown, malformed ids byte-identical on GET and PATCH; median timing within 5 ms; 301 to the survivor, 409, 410; If-Match 428/412; replay after a revoked grant shows nothing more.
Decisions taken from the audit: writes return only `{id, version}` (the idempotency store replays bodies verbatim for 24 h; PADR-013 rule), If-Match required on PATCH (PADR-013), the survivor id is shown only when the caller can see the survivor, permission is checked before the merged/erased status.
OPEN (for M1-15 or the owner): the core fields (name, date of birth, phone, e-mail) go to every holder of `contacts.view`; only custom fields pass the field catalogue. Confirm against PADR-040 whether the core fields need a classification before real patient data. Not built (not listed): routes to add or remove a contact point after creation, and to record consent.
Reviewers: `isolation-auditor`.

## M1-06 Relationships: guardian_of and authorized_representative_of
Status: done 2026-11-04 (Claude Code) · Depends on: M1-04 · Context: PADR-028, 040 (05e 118), Q-028, Q-034
Steps:
1. Relationship table with recorded authorization, verification, limited scope, revocation.
2. Age of majority read from the locale component (never a literal).
3. Guardian or representative access goes through the one permission point.
Acceptance:
- [x] A revoked relationship stops access at the next request.
- [x] Age of majority differs between the UAE and India packs in a test; a Contact who turns of age loses guardian access by rule.
- [x] Scope limits are enforced (a limited representative cannot read health-only fields).
Isolation cases: relationships between Contacts of two tenants cannot be created.
Built: migration 000016 (schema 16): `contact.relationship` with a guard trigger (a revocation is never undone, a verification never rewritten, the validity end never moves later); `src/modules/contact/relationships.ts`: create, verify, revoke, list, `relationshipAccess` (worked out on every call), `readWardContact` (the only way to read through a relationship; it takes the ward id itself and gives no Grants out). 18 tests in `test/contact-relationships.test.ts`.
Rules: access needs verification (not by the person who recorded it), no revocation, inside the validity window, and for guardian_of a ward under the age of majority from the ward's Location locale (a missing or non-numeric setting, a missing date of birth or Location means no guardian). One live relationship per (from, to, type); widening scope = revoke and create new. spouse_of opens nothing.
Found: PostgreSQL `date` values were read in UTC and showed the day before in time zones ahead of UTC (date of birth since M1-04); fixed in the Contact module with a regression test. `authorization_ref` can hold an ID-document number: keep it behind field visibility when routes exist. `verifyRelationship` and `relationshipAccess` have no permission check: the M1-07 or later routes must add `contacts.manage`.
Reviewers: `isolation-auditor`, `migration-reviewer`.

## M1-07 Staff-confirmed merge
Status: done 2026-11-06 (Claude Code); gate waived by the owner · Depends on: M1-05, M1-06 · gate: own-words Domain modeling · Context: PADR-014, 029 (05b 300-335), 05e §2.3, 013
Steps:
1. Merge command: staff proposes, a second step confirms; moves contact points, relationships, inquiries and notes; keeps a merge record.
2. Old id answers 301/409 per the contract. A4 guard catalogue gets a "merge in progress" guard (`TASKS-S17` 430).
Acceptance:
- [x] A merge never runs without confirmation; two concurrent merges of the same Contact leave one winner. (`test/contact-merge.test.ts` "propose and confirm", "concurrency": A-into-B against B-into-A raced 5 rounds, exactly one wins; one request confirmed twice at once merges once; run 5 times green.)
- [x] Old id returns the contract response; search and the feed show the winner only. (`test/contact-merge-api.test.ts`: GET 301 to the survivor, PATCH 409 `record_merged`, gone from the list; feed `merged` for the loser, `updated` for the survivor, ids only.)
- [x] A merged-away person's data is not left on the loser in search or the typed index. (search and typed-index rows deleted in the merge transaction; a unique custom value is free again.)
Isolation cases: cross-tenant merge refused as 404 (foreign, unknown and malformed ids byte-identical on propose, read, confirm, cancel; foreign Contact as loser or survivor).
Built: migration 000017 (schema 17): `contact.merge_request` (one open proposal per loser; a trigger keeps a request starting open, a closed one closed, and the version rising by one). `src/modules/contact/merge.ts` (propose, confirm, cancel, read, merge movers, guard `contact_not_merging`), `merge-routes.ts` (`POST /v1/contact-merges`, `GET /v1/contact-merges/{id}`, `POST .../confirm`, `POST .../cancel`), problem codes `merge_already_proposed` and `merge_not_open` (409), `reassignAttendees` in the booking component (Inquiries follow their attendees), module guards in the automation registry (looked up at run time; unknown or missing fails closed), the worker entry moved to `src/app/worker.ts` so both processes register module guards. 23 + 4 tests.
Rules: contact-point links move (a point both used stays once); CONSENT merges conservatively (PADR-029): the loser's newest opt-out per point, channel and purpose is appended for the survivor (never stamped before the survivor's newest record), an opt-in only where the survivor has none; number-level records untouched. Relationships are re-created on the survivor and the old ones revoked (`merged`); guardian_of and authorized_representative_of come over UNVERIFIED and need a second person's verification again. No field is filled from the loser (date of birth or Location would change access); custom values stay only on the tombstone. Booking attendees move; on a booking both attended, the loser row stays and the guard treats it as the same person. Other modules add merge movers at the composition root (`src/app/main.ts`, empty today: Inquiry M1-11, notes M1-13, Deal M1-14).
OWNER TO CONFIRM: (1) the same staff member may propose and confirm (no second person needed, because guardian links now need fresh verification anyway); say if you want a second person. (2) an abandoned open proposal blocks guarded automation for that Contact until someone confirms or cancels it; no expiry yet. (3) consent stays per contact point: after a merge the survivor's opt-out on one number does not stop marketing on another number that has an opt-in.
Follow-ups: attendee moves write no change entry per booking and `booking_attendee` still has no foreign key to `contact.contact` (low; add with the booking module work); Location-scope route cases (caller sees one Contact but not the other) are covered by the shared `visible` check but have no own test.
Reviewers: `isolation-auditor` (no cross-tenant leak; high finding on copied relationship verification fixed, plus the guard wiring, route check order, error payload, consent timestamp, `moved` counts only for managers), `migration-reviewer` (commit; trigger hardened on insert and version).

## M1-08 Retention hold and erasure ledger
Status: done 2026-11-06 (Claude Code); gate waived by the owner · Depends on: M1-05 · gate: own-words Domain modeling · Context: PADR-029 (05b 300-335), 042 (05c 192-215), 05e §2.3 (29-37), PADR-067 option b (accepted 2026-10-15, 05e 302-306), Q-025, Q-029 (08b 33)
Steps:
1. Retention hold with reason and review date; no default hold for the clinical-records duty (Q-025). Views of held records are audited.
2. Erasure ledger: UUID-only entries, plus a keyed fingerprint of erased phones and e-mails used only to block re-import (on by default). Erasure lag 35 days.
3. `retention.manage` permission gates holds and erasure.
Acceptance:
- [x] The ledger holds no name, phone or e-mail in clear text. (`test/retention.test.ts` "holds no name, phone or e-mail": every ledger and fingerprint row dumped as JSON and read by the real scanner `scanText` from `tools/checks/privacy-scan.ts` with the synthetic set; zero findings, and the same dump plus one planted e-mail is flagged.)
- [x] A held record cannot be erased; releasing the hold allows it. (`recordErasure` answers 409 `record_held`, after release it succeeds; a hold and an erasure raced 5 rounds leave exactly one, the race test fails when the lock is removed; a hold and a merge confirmation raced 5 rounds leave exactly one.)
- [x] A fingerprint of an erased phone blocks re-import of the same phone and only that. (the same phone and the e-mail blocked; the mother's shared family phone, a neighbouring number and the phone as an "e-mail" not blocked.)
Isolation cases: ledger, holds and fingerprints invisible to tenant B and its inserts for A refused by the policy; the same phone fingerprints differently per tenant (HKDF of the root with the tenant id); B's hold routes on A's Contact answer byte-identical to unknown and malformed ids.
Built: migrations 000018 (three tables `platform.retention_hold`, `platform.erasure_ledger`, `platform.erasure_fingerprint`; feed op `removed_from_scope`, added NOT VALID) and 000019 (validates it in its own transaction, no write lock); schema 19, build works from 18. `src/platform/retention` (holds, ledger with `keep_until` = erased + 35 days, `erasedAmong` for the restore copy-back, versioned HMAC fingerprint keys, per-record advisory lock). `src/modules/contact/retention.ts`: place and release (Contact row lock first, search rows flagged held, feed `removed_from_scope` and `updated`), `assertHeldVisible` and `heldVisibleTo` (a held Contact is 404 without `retention_hold.view`; a holder's read is audited `contact.held_read`; a merged Contact never redirects to a held survivor), `erasureFingerprintValues` (only points no other active Contact uses). Routes `POST /v1/contacts/{id}/retention-hold`, `POST .../retention-hold/release`, `GET .../retention-holds` (need `retention.manage`, `retention_hold.view` and `contacts.view` in the Contact's Location). Held Contacts are left out of lists, get no marketing (`canSendMarketing` reason `held`) and cannot be merged (409 `record_held`). Permission `retention.manage`; problem codes `record_held`, `retention_hold_exists`, `retention_hold_not_open`; config `CRM_ERASURE_FINGERPRINT_KEY` (base64, 32+ bytes; without it an erasure with values to fingerprint is refused). 12 + 5 tests.
OWNER TO CONFIRM: (1) a shared phone or e-mail (still used by another active Contact) is not fingerprinted, so erasing a child never blocks re-importing the mother. (2) fingerprints never expire (re-import stays blocked for as long as the setting is on); ledger rows are ids only and are kept too, the 410 turns into 404 after the 35-day lag. (3) the re-import block has no tenant on/off switch yet (always on, the recommended default); a tenant setting comes with the import work. (4) a held Contact cannot be merged; people with `retention_hold.view` may still edit a held Contact. (5) deciding on holds needs `retention_hold.view` as well as `retention.manage`.
Follow-ups: the release gate catalogue (`tools/checks/db-catalog.ts` APPEND_ONLY) should list `platform.erasure_ledger` and `platform.erasure_fingerprint` (owner approval for `tools/checks/`); `findContactsByPoint` still returns held Contacts (inbound routing and M1-12 must filter); feed entries for a hold carry the unchanged Contact version, so consumers act on `op` (write it into the feed contract with M1-17, and hide held ids from clients without the permission there); M1-09 must lock the Contact row before `recordErasure` (same order as a hold, no deadlock); during a rolling deploy old copies still list held Contacts until replaced (release note); the root key lives in an environment variable until the PADR-041 key service.
Reviewers: `migration-reviewer` (high fixed: the VALIDATE moved to its own migration so the feed table is not write-locked during the scan; trigger now allows only a release), `isolation-auditor` (fixed: held survivor revealed through a merged Contact's redirect, hold routes needing only `retention.manage`, key rotation silently ending the block (key version column), Location re-checked after the row lock; tests added).

## M1-09 Erasure execution
Status: done 2026-11-09 (Claude Code) · Depends on: M1-07, M1-08 · Context: PADR-029, 042, 004 (05a 173), PROOFS A7, `TASKS-S17` 441
Steps:
1. Erasure work kind (declares pool, priority, ordering key, expiry, pause, retry, lease, timeout, dead-letter owner; emits no business events).
2. Clears the Contact, contact points, relationships, typed index, search entries, audit values and the import archive; keeps the ledger entry.
3. Restore plus rebuild must not bring an erased person back (closes A7 gap).
Acceptance:
- [x] After erasure no table, search entry, index row, audit value or archive row holds the person. (`test/erasure.test.ts`: a scan of EVERY table of the database for the name, date of birth, phone in four forms, e-mail and a free-text custom value finds the person in `contact.contact`, `contact.contact_point`, `platform.search_entry`, `platform.field_value_index` before, and in none after; the same for the inbound WhatsApp tables (conversation, consent evidence, click ids). The audit-value table and the import archive do not exist yet: they join the scan with the work that creates them.)
- [x] After a restore and rebuild the person is found nowhere (A7). (a backup taken BEFORE the erasure is copied back with `copyBackContacts` (live ledger wins, restored copy's ledger never read) and `rebuildContactSearch` runs: the person is in no table and no search result, the other person is back; a mutation case shows the same copy-back brings the person back without the ledger check. A7 gap (c) closed in `PROOFS.md`.)
- [x] Erased id answers 410; the objection record is kept (05e 120). (`test/erasure-api.test.ts`: 202, then 410 on GET, PATCH and a second erasure during the 35-day lag, and 404 byte-identical to an unknown id after it; a family phone keeps the erased person's opt-out as a number-level opt-out (source `erasure`), the other user still gets no marketing.)
Isolation cases: erasing in tenant A touches nothing in B (a Contact of A is 404 for B on the route; the work run in B's context finds no ledger entry; the erasure role sees none of B's rows); the erasure role cannot read a name.
Built: migrations 000020 and 000021 (grants for the new database user `crm_eraser`, created by `tools/db/bootstrap.ts`, owner-approved 2026-11-06; schema 21). `src/modules/contact/erasure.ts`: `eraseContact` (locks the person and every Contact merged into them in id order and checks the set did not change while waiting; locks each contact point so two sharers erased together cannot both treat it as shared; refuses a held or merged id; ledger and fingerprints of the person's OWN phones and e-mails; anonymizes name, date of birth, language and custom values except "keep for counts" fields; removes search and typed-index rows; revokes relationships `erased`; supersedes open merge proposals; feed `erased`; name sweep returns a review list of other records), `clearErasedContact` and the work kind `contact.erasure` (pool d, priority 1, never expires, runs while suspended, holds in maintenance, no Membership re-check, dead letter to platform operations), `copyBackContacts`, `rebuildContactSearch`, route `POST /v1/contacts/{id}/erasure`. Database user `withEraser` helper, repo rule `eraser-only-in-erasure`, catalog check `ERASER_COLUMNS` (exact columns and deletes it may have) with mutation cases, `contact.consent` and the ledger tables on the append-only list. 14 + 4 tests plus 5 new catalog and rule cases in the A1 proof.
OWNER TO CONFIRM: (1) the erasure user may read the kind and value of contact points and delete from the two inbound WhatsApp tables (it needs the number to clear them); it works only inside one tenant and only on points the ledger names. (2) another person's consent records on a number are never deleted (they are append-only), so a number that still carries someone else's record or the number-level objection stays in `contact_point` with no link to anyone; the erased person's own consent rows go. (3) a shared phone's inbound WhatsApp conversation (opt-out flag, click ids) stays, since it belongs to the people who still use the number. (4) the erasure work does not re-check the Membership that decided it: the decision is in the ledger and removing that staff member must not cancel an erasure. (5) the review list covers only the Locations the caller can see; merged duplicates in other Locations are erased with the person. (6) deciding an erasure needs `retention.manage`, `retention_hold.view` and `contacts.view` in the Contact's Location.
Follow-ups: INFRASTRUCTURE (owner approval): create `crm_eraser` before deploying migration 000020 (login, no superuser, no create-db, no create-role, no BYPASSRLS, no memberships) with its own credentials (today the config gives it the shared password) and keep `crm_owner` as the database owner; the API process does not need the eraser pool, only the worker; the review list stops at one page (`MAX_PAGE`) without saying more exist; the name sweep leaves its statement timeout on for the rest of the erasure transaction; the same 410-then-404 rule for the hold routes' erased answer; `related_ids` keeps the person's own points and relationships only; the repo rule matches the literal `withEraser(` only. Audit values and the import archive are cleared when those tables exist (the work is the place).
Reviewers: `isolation-auditor` (Opus; high fixed: the work deleted other people's consent, and the inbound WhatsApp number survived; medium fixed: a merge committing during the erasure left a duplicate; low fixed: relationship version race, 410 after the lag on the erasure route, shared points left out of the ledger), `migration-reviewer` (Opus; blocker was the out-of-date contact API test; `contact.consent` added to the append-only list).

## M1-10 Company
Status: done 2026-11-09 (Claude Code) · Depends on: M1-05 · Context: PADR-014, 017, `docs/knowledge/09` blueprint 208-258
Steps: Company table, link to Contacts, API, custom fields, feed and audit. Product Catalogue is M9 (05f §7.1 #22).
Acceptance:
- [x] CRUD and contract tests as in M1-05; a Contact can belong to several Companies. (`test/company-api.test.ts`: create 201 with `Location`, read with a strong ETag, PATCH needs `If-Match` (428 without, 412 stale with the current ETag), archive, list without archived Companies unless asked, custom fields by key with the field catalogue (a value the caller may not read is omitted, not null), responses validated against the OpenAPI schemas; one Contact in two Companies, role changes on re-link, a free-text role is refused.)
Isolation cases: table (RLS policy and foreign keys in the catalog check, writing a row for another tenant is refused), routes (GET, PATCH, contacts list, link, unlink and a Contact's Companies answer byte-identical 404 for another tenant's, unknown and malformed ids; a cross-tenant link is refused), feed and audit (ids and versions only; the Company name is in neither).
Built: migration 000022 (schema 22): schema `company`, `company.company` (name, custom values, status active/archived, version) and `company.company_contact` (Company, Contact, optional role code; composite foreign keys; a Contact once per Company). `src/modules/company`: commands (`createCompany`, `updateCompany`, `listCompanies`, `linkContact`, `unlinkContact`, `listCompanyLinks`, `listCompaniesOfContact`), routes (`/v1/companies`, `/v1/companies/{id}`, `/v1/companies/{id}/contacts`, `/v1/companies/{id}/contacts/{contactId}`, `/v1/contacts/{id}/companies`), permissions `companies.view` and `companies.manage`, problem code `company_archived` (409). Merge: `companyMergeMover` moves the loser's links to the survivor (a Company both belonged to keeps one link and the survivor's role). Erasure: a new `ErasureHook` in the Contact module (run inside `eraseContact`, registered at the composition root, counts only in the audit row); `companyErasureHook` deletes the erased Contacts' links and never the Company (PADR-014 amendment E). A Company's Contact list and a Contact's Company list are cut down to the Contacts the caller may see (Location scope, retention hold, not merged or erased). 5 + 7 tests.
OWNER TO CONFIRM: (1) a Company is visible to the whole tenant (no Location), while its linked Contacts stay Location-scoped; (2) linking a Contact needs `companies.manage` and the Contact visible to the caller, not `contacts.manage` in the Contact's Location (the link belongs to the Company); (3) "delete" is an archived status (PADR-029: no general soft delete), and an archived Company accepts no new links but keeps the old ones; (4) the role on a link is a short code, the code list is the tenant's to agree.
Follow-ups: Contact create and update write no search rows today (only the rebuild does), and Companies have none either: search (M8) must index both; a Company custom-field read view and the Company as a Referrer or Deal Party come with M1-11 and M1-14; `ErasureHook` is the seam for Task, Conversation and Inquiry links (M1-11 to M1-13). RELEASE NOTE: while old and new copies run together, an old copy can erase or merge a Contact without the Company hook, leaving a link; after the deploy run a one-time sweep per tenant (delete links of erased Contacts, move links of merged ones) and record the counts. Link changes are in the audit trail but not in the change feed. `GET /v1/contacts/{id}/companies` answers 409 for a merged Contact (the Contact routes answer 301). A `companies.view` granted for one Location acts tenant-wide for the list but not for custom-field reads (Company permissions are tenant-wide when roles are assigned). A restore copy-back of links, when it exists, must skip ids in the live erasure ledger. The index `company_name_idx` is unused until a name search or sort is built.
Reviewers: `isolation-auditor` (Opus; medium fixed: a link created while the Contact was being erased or merged survived it (the link now takes a shared lock on the Contact row, with a repeated concurrent test that fails without it); fixed: erased Contacts answered 410 forever on the Company routes (now the shared 410-then-404 rule); holder reads through Company routes are audited like the Contact routes; the Contact list of a Company is paged; tests added for Location scope and the lag), `migration-reviewer` (Opus; migration unchanged; added the direct composite-key test; oasdiff checked locally).

## M1-11 Inquiry: stages, attribution, Referrer, inactivity
Status: done 2026-11-09 (Claude Code) in two PRs (design: Opus planner, agreed 2026-11-09): 11a merged as #53, 11b in the next PR · Depends on: M1-05, M1-10 (a Referrer can be a Company) · Context: PADR-014, 038 (05c 86-110), 017 (05a 428), Q-033, `src/platform/reporting`
Steps:
1. Inquiry table; tenant stages mapped to open/won/lost. (11a)
2. First-touch attribution with provenance. Referrer is a separate credit. (11a)
3. Inactivity parameter with a bulk preview (what would change), applied through a parameter-change work kind that emits no business events. (11b)
4. Real Inquiry source for reporting, replacing the proof stub (`TASKS-S17` 437). (11a switches the views to the module; 11b rewrites A6 onto the module commands and removes the stub functions)
Acceptance:
- [x] Moving a stage changes the open/won/lost state the reports read. (11a: `test/inquiry-reporting.test.ts`: new -> won -> reopened -> lost updates the view's outcome, closed month and reason, the stored `inquiry_outcome` rollup and `readInquiryOutcomes`, including the Dubai month boundary; a full rebuild equals what the events built; re-categorising or retiring a stage behind the app's back leaves past outcomes unchanged because reports read the STORED outcome.)
- [x] Attribution is written once and never overwritten by later touches; Referrer credit is separate. (11a: `inquiry.first_touch` has no update or delete grant (42501 for `crm_app`), a second insert hits the primary key, `touchInquiry` and PATCH leave it byte-identical; the identifiers (`ctwa_clid`, lead id, ad URL and headline, raw import value) sit in a separate erasable table and are never returned; a Referrer is its own record, reported side by side with the source and never summed.)
- [x] Bulk preview matches what the change then does. (11b: `test/inquiry-inactivity.test.ts`: with nothing in between the preview's id set equals the closed id set and `planned = closed`; with stage moves and touches in between `closed + skipped = planned` and every skipped id is one that changed; forward mode closes nothing now and the daily sweep later closes only by `greatest(last_activity_at, effective_from)`; raising N reopens nothing; a backlog close emits NO business event, writes feed entries with origin `parameter_change`, and the `inquiry_outcome` rollup still equals a full rebuild because the close marks the keys itself (mutation case: with a no-op `markDirtyFor` the rollup goes stale).)
Isolation cases: table (every `inquiry.*` table: policy, composite keys, B sees none of A's rows), views (union of the old stub branch and the real branch, `security_invoker`), routes (404 byte-identical for another tenant's, unknown and malformed ids), merge mover and erasure hook (touch only their tenant); preview and parameter-change kind in 11b.
Built (11a): migration 000023 (schema 23): schema `inquiry` with 10 tables (`stage`, `lost_reason`, `source`, `referrer`, `inquiry`, `first_touch`, `first_touch_identifier`, `stage_change`, `referrer_change`, `attendee_link`), an index for every foreign key, outcome checks; `platform.rv_funnel_inquiry` replaced with `CREATE OR REPLACE` keeping its first 10 columns and appending 10 more (union of the old stub rows and the real rows), new view `platform.rv_inquiry_attendee`; the stub tables stay until a contract release. `src/modules/inquiry`: commands (create, move stage, set Referrer, link attendee, touch, update), settings (stages, lost reasons, sources, Referrers), routes (`/v1/inquiries`, `/stage`, `/referrer`, `/attendee-links`, `/stage-history`, `/v1/contacts/{id}/inquiries`, `/v1/inquiry-stages`, `/v1/inquiry-lost-reasons`, `/v1/inquiry-sources`, `/v1/referrers`), permissions `inquiries.view` (per Location), `inquiries.manage`, `inquiry_settings.manage` (tenant-wide), 10 new problem codes. Reporting: `funnel.ts` reads only published views; rollup kind `inquiry_outcome`; `Reporting.markDirtyFor` marks the OLD rollup keys before a change that moves a record (referrer, Location) so A6 gap (e) closes for corrections; `inquiry.stage_changed` and `inquiry.referrer_changed` events. `makeInquiryMergeMover({ reporting, bus })` (moves Inquiries and Referrer credit; clears any self-referral a merge would create) and `inquiryErasureHook` (deletes the identifiers, keeps source, campaign, ad, stage, outcome and dates, retires the erased Contact's Referrer). `lockCompanyShared`. Created Inquiries lock the Contact (and the Referrer's Contact) first, as erasure and merge do. 51 + 19 tests; A6 runs UNCHANGED and green.
OWNER TO CONFIRM (11a, recommended answers built in): (1) one pipeline per tenant at launch; (2) attribution is truly write-once, no correction in M1 (a mistyped source stays wrong; a later audited correction record is possible); (3) the Inquiry's own Contact cannot be its Referrer, and a merge that would create that clears the credit (history row origin `system`); (4) reopening a won or lost Inquiry is allowed for `inquiries.manage`, a stage's category can never change (create a new stage and retire the old one); (5) `patient_kind` is `existing` when the Contact had an attended visit before the Inquiry, otherwise `new`, stored at creation and never recomputed; (6) won is a manual move in M1 (automatic on the first attended visit comes with M2/M6); (7) activity = stage move, PATCH, attendee link, Referrer set, `touchInquiry` from later modules; (8) the core source categories: meta_ads, whatsapp_ad, google_ads, website, referral, walk_in, phone, organic_social, other, unknown; (9) all-digit campaign and ad codes are accepted (Meta and Google ids are digits), so a phone number typed there would be kept and returned; (10) `tools/checks` APPEND_ONLY should also list `inquiry.stage_change`, `inquiry.referrer_change`, `inquiry.attendee_link` and `inquiry.first_touch` (not done, needs your approval).
Follow-ups: RELEASE NOTE: while old and new copies run together, an old worker handles `inquiry.*` events for real Inquiries through the old stub joins and marks no rollup dirty, and dead-letters `inquiry_outcome` dirty rows; after the rollout enqueue a `recent` rebuild per tenant (or hold pools b and d until every copy is new), and run the one-time link sweep from M1-10. Search rows for Inquiries (M8). The meaning of `referrer_id` in the view differs by branch (stub rows point at `platform.referrer`, real rows at `inquiry.referrer`): never join the column to one table only. Within a tenant the attendee-link route answers 422 for a visit that belongs to another Contact and 404 for an unknown visit (a small existence probe for staff with `inquiries.manage`). `platform.inquiry`, `platform.inquiry_link` and `platform.referrer` are dropped in a contract release after 11b (removing `platform.inquiry_link` from APPEND_ONLY needs your approval). The inactivity rule, its preview, the sweep and the backlog-close work kinds, `platform.parameter_version`, the A6 rewrite and the pre-deploy per-tenant stub-row count are 11b.
Built (11b): migration 000024 (schema 24): `platform.parameter_version` (generic versioned tenant parameters, select + insert only, value within registered bounds), `inquiry.inactivity_preview` / `_preview_item` / `_change` (only the progress columns are updatable; a unique index allows one running change per tenant), `stage_change.inactivity_change_id`, and both reporting views replaced WITHOUT the old stub branch (same 20 columns, same order). `src/platform/parameters`: catalogue, bounds, template check. `src/modules/inquiry`: preview and apply (advisory lock, base-version staleness, expiry, one running change), the daily sweep kind `inquiry.inactivity_sweep` and the backlog kind `inquiry.inactivity_backlog_close` (every PADR-049 field declared; batches of 200 re-checked under the row lock; origin `parameter_change`, no business events, `markDirtyFor` instead), `ensureInactivitySweep`, routes `GET /v1/inquiry-settings/inactivity`, `POST .../inactivity/preview`, `POST .../inactivity`, `GET .../inactivity/changes/{id}` (permission `inquiry_settings.manage`), 5 new problem codes. The stub functions are deleted from `src/platform/reporting/sources.ts` and no code reads the stub tables. A6 (`test/proofs/a6-reporting.test.ts`) is rewritten onto the module: all 121 `expect` statements are identical to the previous version (checked mechanically); only the setup moved, plus one added line in the A6.4 comparison helper that subtracts the restored Inquiry from the new `inquiry_outcome` rollup, the same way the existing lines do for the older rollups. A6 runs 10 times green. 29 + 12 new tests.
OWNER TO CONFIRM (11b): (1) default inactivity period 90 days, the tenant's allowed range 30-180 (from the dental template), platform bounds 7-365; the template is injected at the composition root until `src/verticals/dental` exists; (2) "going forward only" means an open Inquiry closes when `greatest(last_activity_at, effective_from)` is older than N days; the backlog option closes everything already older; (3) raising N never reopens an Inquiry that was closed for inactivity; (4) the DAILY sweep emits `inquiry.stage_changed` (on-lost automations may fire for it), the one-off backlog close never emits anything; (5) the backlog close re-checks the Membership that started it itself and ends `cancelled` (what was closed stays closed), instead of carrying it on the queue item, because the queue silently drops an item whose Membership was removed and would strand the change at `running`; (6) the daily sweep is ensured hourly per tenant (a sweep due now when none is waiting, running or finished in the last 24 h) instead of re-arming itself a day ahead, because the queue's ordering-key rule would block a backlog close behind a parked sweep; (7) a forward change stores `planned = 0`; (8) the activity that keeps an Inquiry open is the list in 11a (stage move, PATCH, attendee link, Referrer set, `touchInquiry`).
Release notes: deploy order is MIGRATE to 000024 first, then the new API and worker (the new API reports not ready on schema 23; the new worker has no schema check and would dead-letter its first sweeps). Before deploying count stub rows in `platform.inquiry` per tenant under `withTenant` (a migration cannot see them: FORCE RLS); if any tenant has some, rebuild its rollups after the move because stored rollups still include them. An old copy that is still running cannot write stub rows that reports show (nothing in production wrote them). A failed or abandoned backlog change is set to `failed` by the next apply (or the hourly ensure) so a tenant is never locked out. Follow-ups: `tools/checks` APPEND_ONLY should also list `platform.parameter_version` (and the 11a history tables) (needs your approval); optional hardening: validate the new `stage_change` foreign key `NOT VALID` then `VALIDATE`, and a database check for `closed + skipped = planned` on done backlog changes; applied previews and their items are kept forever (ids only); the contract release that drops `platform.inquiry`, `platform.inquiry_link` and `platform.referrer`.
Reviewers: `isolation-auditor` (Opus; 11b high fixed: a backlog change whose work item ended dead, dropped or missing stayed `running` for ever and blocked every later apply (now reconciled to `failed`, and the handler's last attempt also ends it `failed`); medium fixed: no test that both entry points register the new kinds, one failing tenant stopped the hourly arming for the rest (now per tenant, with an error code in the log); low fixed: one shared config, no dead sweep pile-up), `migration-reviewer` (Opus; commit, no blockers; locking note for later).
Reviewers (11a): `isolation-auditor` (Opus; fixed: merges in production did not refresh referral reports (the mover now gets `reporting` and `bus`), action responses stored viewer-shaped data in the idempotency table, a merge could credit an Inquiry to its own Contact, held-read audit missing on lists, personal data attachable to an erased Contact's Inquiry, Referrers exposing hidden Contacts and surviving erasure, retired initial stage, no-op Referrer change deadlock), `migration-reviewer` (Opus; fixed: nine unindexed foreign keys, two outcome checks, immutable column types, stub linker could double-link an attendee). Both ran with a test-writer and a builder (Opus) working from one written spec.

## M1-12 Task model
Status: done 2026-11-09 (Claude Code) · Depends on: M1-05 · Context: PADR-014, 051, `src/platform/automation`, `TASKS-S17` 430, 434, 451
Steps:
1. Task table (owner, due, subject link, state), API.
2. Automation task action and deadline tasks (A10 gap); guard catalogue entries for consent and retention hold.
Acceptance:
- [x] An automation rule creates a task through the registry action; a retention hold or opt-out guard blocks the rule action. (`test/task-automation.test.ts`: Contact- and Inquiry-triggered rules create the task through the registered `create_task` implementation WITHOUT any booking row; a held Contact and an opted-out Contact exit the run `guard_failed` with no task, each with a positive twin; the guards fail closed for merged, erased and unknown Contacts; a retried step with the same execution key makes exactly one task; a PRODUCTION-ORDER test builds the runtime the way `main.ts` does (buildRuntime first, module registrations after) and proves the rule still starts - this failed before the engine fix.)
- [x] A10 deadline tasks and the one admin alert for re-categorized templates are tested. (`deadlineTasksForStricterTemplate`: one task per affected booking due 24h before the visit (clamped to now), nothing when not stricter; EXACTLY one alert per template change under `Promise.all` x5 (execution key `template_recat:<templateId>:<metaCategory>`); a second re-categorization of the same template gets its own single alert. Real template-to-booking linking is M4; A10 stays PARTIAL.)
Isolation cases: table (RLS, composite keys refused cross-tenant, B sees nothing), routes (byte-identical 404s for foreign, unknown and malformed ids on every route), automation action (a rule in tenant A never touches B; rule isolation tested).
Built: migration 000025 (schema 25): schema `task`, `task.task` (state open/done/cancelled with timestamp checks, type CODE, title <=200 and completion note <=500 as free text, origin, workflow run id, unique execution key per tenant, composite keys to Contact, Inquiry, Location, Membership and Booking, an index per key). `src/modules/task`: commands (create, update, complete, reopen, cancel, list; a Contact is locked shared so a task cannot be attached to a person being erased or merged; a repeated execution key returns the existing task), routes (`/v1/tasks`, `/{id}`, `/complete`, `/reopen`, `/cancel`, `/v1/contacts/{id}/tasks`; writes answer `{id, version}` so the idempotency store never holds title text), permissions `tasks.view` and `tasks.manage` (per Location; a task without a Location needs a tenant-wide grant), problem code `task_subject_mismatch` (422). Platform automation: `registerActionImpl` seam on the registry (the engine runs a registered implementation and falls back to the loud-failing executor), the engine loads a booking ONLY when a step names a booking guard (Contact and Inquiry rules run without one; booking runs unchanged, A4 proof byte-identical), and `onTriggerRegistered` so triggers registered AFTER buildRuntime still subscribe - without this no Contact or Inquiry rule could ever start in production (found by the test-writer, the second composition-root bug this milestone). Guards `contact_not_held` and `contact_marketing_allowed` (registered by `registerTaskAutomation`). `taskMergeMover` and `taskErasureHook` (title and note cleared on erasure, type/state/dates stay). 46 + production-order tests; A4 and A10 proofs unchanged.
OWNER TO CONFIRM: (1) task states open/done/cancelled, reopen allowed for `tasks.manage` from done or cancelled; (2) a task may stand alone with no Contact; (3) the re-categorization admin alert is a tenant-wide Task of type `admin_alert` (no notification channel exists yet); (4) the opt-out guard (`contact_marketing_allowed`) blocks when NO channel has an effective marketing opt-in; per-channel checks for real sends come with M4; (5) deadline tasks fall due 24 hours before the booking, clamped to now; (6) task titles are free text: cleared on erasure, never in the feed, audit, idempotency bodies or logs; (7) step parameter values are codes or plain numbers (up to 6 digits), so `due_in_hours: 48` works and free text is still refused at publish.
Follow-ups: the M4 caller of `deadlineTasksForStricterTemplate` MUST pass `metaCategory` (without it a second change of the same template raises no new alert); one erased or merged Contact in a deadline batch stops the whole batch (M4); a "task overdue" trigger and due-time timer kind are later work; consider moving the two guards to the contact module next time it is open.
Reviewers: `isolation-auditor` (MERGE AFTER FIXES; fixed: `deadlineTasksForStricterTemplate` silently merged every re-categorization after the first into one alert when no discriminator was given - a discriminator (`metaCategory` or `version`) is now REQUIRED, refused otherwise; the admin alert is now created BEFORE the per-booking loop so one erased or merged Contact's booking can never swallow the safety net), `migration-reviewer` (COMMIT, no blocking findings; advisory: `done_by` has no FK to Membership, matching the repo's existing pattern for similar actor columns).

## M1-13 Conversation shell
Status: done 2026-11-09 (Claude Code) · Depends on: M1-05 · Context: PADR-014, `docs/knowledge/09` blueprint; no channel logic (M4)
Steps: conversation and message-stub tables linked to Contact; no sending. API, feed, audit. Message bodies are classed as health data by default.
Acceptance:
- [x] A conversation attaches to a Contact; visibility follows the Contact's permissions; erasure (M1-09) clears it. (`test/conversation.test.ts`, `test/conversation-api.test.ts`: resolved threads follow the Contact's Location and permissions (`conversations.view`/`conversations.manage`); held-for-staff threads (no Contact, a shared number, CR-025) are visible with plain `conversations.view`; erasure (PADR-014 amendment E) clears bodies, provider ids and identifiers and detaches the thread — the row stays, as a merged/erased person's shared records are never cascaded away; a full-database scan finds nothing identifying afterward in every channel.)
Isolation cases: table (RLS, composite keys, byte-identical cross-tenant 404s), routes (held Contact 404 + audited holder read, merged 301, erased 410-then-404, Location scope), races (link vs erasure, create vs erasure, message vs erasure, two PATCHes with one version, merge vs link — 5 rounds each).
Built: migration 000026 (schema 26): schema `conversation` with `conversation.conversation` (channel, first-touch codes, identity_state `resolved`/`held_for_staff`/`detached` with the check `(resolved) = (contact_id is not null)`), `conversation.conversation_identifier` (erasable: ctwa_clid, meta_lead_id, wa_source_url, wa_headline, raw_source_value), `conversation.message_stub` (body and provider_message_id are health-classed free text; a guard TRIGGER makes crm_app's update grant on them CLEAR-ONLY — database-enforced, not just application discipline, matching the merge_request/retention_hold guard pattern). `src/modules/conversation`: commands (create, link, update, record a message stub, merge mover, erasure hook), routes (`/v1/conversations`, `/{id}`, `/{id}/messages`, `/v1/contacts/{id}/conversations`), permissions `conversations.view`/`conversations.manage`, problem codes `conversation_closed`, `conversation_already_linked`, `conversation_subject_mismatch`. Bodies AND provider message ids (a WhatsApp wamid can embed the recipient's number) are hidden without `health_data.view`/`clinical_record.view`; `has_body` is always given, the keys are omitted not null. 46 tests.
OWNER TO CONFIRM: (1) a detached (erased person's) thread stays readable by staff with `conversations.view`; hiding it is a one-line list filter if preferred; (2) threads held for staff (never linked to a Contact) are NOT reached by a Contact's erasure hook — their bodies and identifiers survive, because CR-025 shared-number threads have no Contact to key off; this is inherent to the design, not a bug, and is recorded here for the owner's awareness; (3) the update grant on body/provider id stays for M1 with the new guard trigger (clear-only, database-enforced) rather than removing it; (4) no foreign key to `inbound.whatsapp_conversation` in M1 — M4 merges the two; (5) a linked thread may be moved to a Location other than its Contact's.
Follow-ups: `next_cursor` is built before held threads are filtered out of a list page (the Task and Inquiry list routes do the same) — a caller without `retention_hold.view` can get a cursor that decodes to a hidden thread's id, though not the thread's data; worth a shared fix across modules later. When a feed route or webhook consumer for `conversation` entries exists, it must map `entity_type` to a permission and Location (none does today; `readFeed` is called only from tests).
Reviewers: `isolation-auditor` (MERGE AFTER FIXES; fixed: the erasure hook left `inquiry_id` pointing at the erased Contact's Inquiry, so relinking a detached thread could attach that Inquiry's anonymised attribution to an unrelated new Contact — now cleared alongside `contact_id`; `listConversationsOfContact` had a silent tenant-wide default with no route reaching it today — the default is removed, scope is now a required, visible argument; linking a thread could deadlock against a concurrent merge by locking the new Contact then the old one in the wrong order — the link path now locks the thread directly and never the old Contact; a duplicate `provider_message_id` (a retried webhook) raised an uncaught database error instead of a clean refusal — now mapped to `bad_request`; `provider_message_id` was returned to every caller regardless of `health_data.view` even though erasure treats it as personal data — now hidden with the body), `migration-reviewer` (COMMIT AFTER FIXES; fixed: the body/provider-id update grant had no database-level limit — added the clear-only guard trigger; `body` and `provider_message_id` allowed the empty string, which the partial unique index would have treated as one shared value — both now require at least one character; `first_touch` jsonb had no size limit — capped at 4000 bytes).

## M1-14 Deal, Deal Parties and subject links
Status: done (Claude Code) · Depends on: M1-10, M1-11 · own-words gate waived by the owner 2026-11-04 (see STAGE17.md)
Context: PADR-014 amendments A and B (05a 423/424), PADR-017 Stage 04 (05a 536), R-004.

Steps:
1. First, check mainstream multi-party deal models (R-004) from authoritative sources; write a one-page note with a recommendation.
2. Deal keeps one primary Contact; Deal Parties with their own visibility rules; subject links.

Acceptance:
- [x] The note is saved and reviewed before tables are built. (`docs/decisions/R-004-followup_deal_party_models.md`: Salesforce OpportunityContactRole/Team/Split, HubSpot association labels, Dynamics 365 stakeholders, verified against official docs; reviewed by `independent-reviewer`, verdict PASS after one revision round for two blockers — a silent reclassification against accepted PADR-017 and a unique constraint that never fires — both fixed.)
- [x] A Deal Party sees only what its visibility rule allows; the primary Contact is exactly one. (45 tests across `test/deal.test.ts`, `test/deal-isolation.test.ts`, `test/deal-api.test.ts`, all passing; see Evidence.)

### What was built
- `deal.deal`: one Deal per Inquiry, `primary_contact_id` is the Inquiry's own Contact, enforced by a composite
  foreign key onto a new `inquiry.inquiry` unique constraint `(tenant_id, id, contact_id)` with `ON UPDATE CASCADE` —
  a Contact merge re-points every Deal of the moved Inquiry inside the same statement, no mover code needed for
  that column alone.
- `deal.deal_party`: the other Contacts/Companies on a Deal, a tenant-managed plain role CODE (never T→P, per
  PADR-017) and a platform visibility code (`none`, `own_data_only`); `UNIQUE NULLS NOT DISTINCT` so the constraint
  actually fires with one of contact_id/company_id always null.
- `deal.subject_link`: a generic vertical-owned subject seam (PADR-014 amendment B); no vertical registers a
  validator yet, so every link is refused 404 `subject_type_unknown` by design.
- `dealMergeMover` / `dealErasureHook` registered in `src/app/main.ts`, run **before** the Inquiry mover/hook (see
  below).

### Reviewer findings and how each was resolved
- `independent-reviewer` on the R-004 follow-up note: 2 blockers (role miscategorised as PADR-017's T→P; a UNIQUE
  that never fires on NULL columns) — both fixed, PASS on the second pass.
- `isolation-auditor` on the Deal module: 2 MEDIUM findings, both fixed and proved with new tests:
  1. A party add/remove or subject link/unlink that actually changed something did not always bump the Deal's
     version or write a feed entry. Fixed: `bumpDealVersion` is now the one path for this, called only on a real
     change; a true no-op (replaying the same party/role/visibility, or removing/unlinking something already
     gone) bumps nothing. Proved in `test/deal.test.ts` ("a real party or subject change bumps the Deal's version
     and feed; a true no-op bumps neither") and in the subject-link test.
  2. `dealMergeMover`/`dealErasureHook` only bumped the Deal whose *primary* Contact matched; a Deal touched only
     through a moved/collapsed/deleted *party* row was left with a stale version and no feed entry. Fixed: both
     now collect every Deal id touched by any operation into one set and bump each exactly once. Proved by
     extending the existing merge and erasure tests in `test/deal.test.ts` to assert the version/feed bump on a
     Deal whose primary Contact is neither party being merged/erased.
  - A fix-round regression this uncovered: the version/feed fix above initially still left `addDealParty` calling
    `logDeal` unconditionally even on a true no-op, writing a duplicate feed row at the Deal's *unchanged* version
    (violates PADR-043: one feed entry per version). Caught by the new proof test itself (`new Set(feedVersions).size`
    mismatch), fixed by gating the whole `logDeal` call on `changed`.
- `migration-reviewer` on `migrations/current.sql`: verdict COMMIT AFTER FIXES.
  - Required, fixed: `DealPartyTable.role` in `src/platform/db/schema.ts` was a plain `string` (updatable), but the
    grant only allows updating `visibility`; narrowed to `ColumnType<string, string, never>`.
  - Recommended, fixed: added `comment on constraint inquiry_contact_uq ... is 'required by
    deal.deal_inquiry_contact_fk (ON UPDATE CASCADE); never drop'` so a future `drop ... cascade` on it is not silent.
  - Noted, not a blocker (production holds no data yet):
    - Adding `inquiry_contact_uq` takes an ACCESS EXCLUSIVE lock while PostgreSQL builds its index (a UNIQUE
      constraint cannot be `NOT VALID`). Negligible today (0 Inquiry rows). **If Inquiry rows exist in production
      before this ships**, split it into `create unique index concurrently` + `add constraint ... using index`.
    - `contact_id` is now a key column on `inquiry.inquiry`, so an UPDATE of it takes `FOR UPDATE` instead of
      `FOR NO KEY UPDATE` and briefly conflicts with concurrent inserts of rows referencing that Inquiry during a
      merge. More waiting under load, never wrong data; merge transactions are already short.
    - Rolling-deploy gap: an **old** pod (before this release) running a merge or erasure while new pods create
      Deals would re-point `primary_contact_id` correctly (the cascade is a database-level fix, not application
      code) but would not move/delete `deal_party` rows or bump version/feed for party-only touches, since it has
      no `dealMergeMover`/`dealErasureHook`. **Post-deploy verification query (run once after this rolls out, owner
      action):**
      ```sql
      select count(*) from deal.deal_party p join contact.contact c
        on c.tenant_id = p.tenant_id and c.id = p.contact_id where c.status in ('merged', 'erased');
      select count(*) from deal.deal d join contact.contact c
        on c.tenant_id = d.tenant_id and c.id = d.primary_contact_id where c.status = 'merged';
      ```
      Both must be 0; any rows found were missed by an old pod and can be re-run through the new movers/hooks.

### Owner to confirm (not blockers; recorded for the owner's decision list)
1. Booking's half of PADR-014 amendment B (subject links from a Deal to a Booking) is explicitly **out of scope**
   for M1-14 — no vertical registers a subject validator yet, so every link answers 404 `subject_type_unknown`.
2. The post-deploy verification query above (migration-reviewer finding 4) — run once, after this release reaches
   production, by whoever deploys it.
3. Deal Party role codes are tenant-managed plain T codes (per PADR-017, never T→P/category) — confirms the
   independent-reviewer's fix to the R-004 follow-up note is the owner's intended reading of PADR-017 Stage 04.

Isolation cases: table RLS/FORCE/policy, composite FK cross-tenant refusal (including the new `inquiry_contact_uq`),
B's reads/commands on A's ids, a merge/erasure in A touching nothing in B, 5-round races (party add vs. erase,
party add vs. merge, party add vs. primary merge, concurrent reads/creates during a merge cascade, two closes at
once).

### Evidence
- `npx vitest run test/deal.test.ts test/deal-api.test.ts test/deal-isolation.test.ts` — 45/45 passed.
- `npm run ci` — all gates PASS (lint, types, boundaries, repo rules, knowledge index, dependency audit,
  migrations + catalog, isolation suite/proofs/tests, web build/bundle/a11y/contrast/keyboard/network/rtl,
  telemetry privacy, OpenAPI lint).
- `docker run --rm tufin/oasdiff breaking` against `main`'s `api/openapi.yaml`: "No breaking changes to report."
- `node tools/checks/db-catalog.ts`: OK, after `npm run db:watch` applied the final `current.sql`.

Reviewers: `independent-reviewer` (note, PASS after 1 revision), `isolation-auditor` (module, 2 MEDIUM findings
fixed), `migration-reviewer` (migration, COMMIT AFTER FIXES, required fixes applied).

## M1-15 List filters and saved views
Status: todo · Depends on: M1-03, M1-05 · Context: PADR-004, 036, 053, `TASKS-S17` 435
Steps: list filters and saved views run with the viewer's permissions; drill-down from reports through the list API (A6 gap).
Acceptance:
- [ ] A saved view shared with another user shows that user's own permitted rows and fields.
- [ ] A filter on a field the viewer cannot see answers `filter_not_permitted`.
- [ ] A6 drill-down numbers equal the list counts.
Isolation cases: saved views per tenant and user.
Reviewers: `isolation-auditor`.

## M1-16 Staff invite e-mail (closes A2 C3)
Status: done (merged to main 2026-11-03) · Depends on: — · Context: PADR-071, 039, `src/platform/identity`, `src/platform/mail`, PROOFS A2
Steps: staff invite creates a Membership and sends a one-time link through the mail component; the link is single-use and expires.
Acceptance:
- [ ] A link used after the Membership is removed is refused (real link, not test-local).
- [ ] A used or expired link is refused; the e-mail address never appears in logs or URLs.
Isolation cases: invite for tenant A cannot create a Membership in tenant B.
Reviewers: `isolation-auditor`.

## M1-17 Real change-feed endpoint and entity_type check
Status: todo · Depends on: M1-05 · Context: PADR-013, 049, PROOFS A5
Steps: a real feed endpoint replaces the test-only route; `entity_type` gets a CHECK listing the M1 entities.
Acceptance:
- [ ] An expired cursor answers 410 `cursor_expired` on the real route, and a read from the purge point continues.
- [ ] Inserting an unknown `entity_type` fails.
Isolation cases: feed route per tenant.
Reviewers: `isolation-auditor`, `migration-reviewer`.

## M1-18 Staff UI: navigation framework and record screens
Status: todo · Depends on: M1-05 · Context: PADR-070 (accepted), 05f §7.1 #5, #23, #24 (English at launch; navigation framework first; generic default labels such as "Leads" for Inquiry, tenant-configurable), `docs/ui/DESIGN_SYSTEM.md`, `docs/ui/COMPONENT_POLICY.md`, `docs/build/TASKS-UI0.md`
Steps: config-driven navigation framework first; then Contact, Company, Inquiry, Deal and Task list/detail screens with every designed state (empty, loading, error, forbidden, erased, merged). Use `frontend-builder`.
Acceptance:
- [ ] Each record type has an API and a UI demo (c14 exit).
- [ ] No personal data in URLs, titles or browser storage; every string through i18n; screens pass axe (WCAG 2.2 AA).
Reviewers: `ui-reviewer` with screenshots in light, dark and right-to-left.

## M1-19 Two-tenant demo: UAE and India packs
Status: todo · Depends on: M1-18 · Context: Q-053 (08b 60-67), `src/platform/locale`
Acceptance:
- [ ] Two synthetic tenants (UAE and India) show correct phones, dates and age of majority on every M1 screen and API response.
Reviewers: `ui-reviewer`.

## M1-20 Proof re-runs and PADR-073 closure
Status: todo · Depends on: M1-09, M1-12, M1-15, M1-16, M1-17 · Context: PADR-073 points 3 and 6, `docs/status/PROOFS.md`
Steps: re-run A1 (every new table), A5, A7; bring A2, A3, A5 and A11 to PASS, or tie each remaining gap to a named task in a later milestone.
Acceptance:
- [ ] `PROOFS.md` shows PASS, or PARTIAL with each remaining gap named to a later task, for A2, A3, A5, A11; evidence listed.
Reviewers: `proof-runner`, then `independent-reviewer`.

## M1-21 Exit verification and stage close
Status: todo · Depends on: all above · Context: c14 119, `/stage-close`
Acceptance:
- [ ] API and UI demo per record type.
- [ ] Contract tests include merged 301/409 and erased 410.
- [ ] A1 covers every new table; `npm run ci` is green.
- [ ] Erasure clears records, typed index, audit values and import archive.
- [ ] UAE and India demo is shown.
- [ ] `/stage-close M1` run; status files match `git log`.
Reviewers: `independent-reviewer`, `isolation-auditor`.
