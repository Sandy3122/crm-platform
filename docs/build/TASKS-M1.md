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
Status: done, one criterion PARTIAL — owner accepted 2026-11-10, M7 follow-up noted below (Claude Code) · Depends on: M1-03, M1-05 · Context: PADR-004, 036, 053, `TASKS-S17` 435
Steps: list filters and saved views run with the viewer's permissions; drill-down from reports through the list API (A6 gap).
Acceptance:
- [x] A saved view shared with another user shows that user's own permitted rows and fields. A saved view
  stores only a name and a filter spec, never materialized rows; "running" it means calling the normal list
  route with those filters, so the viewer's own permissions and field visibility apply every time by
  construction. A shared view naming a custom field the viewer cannot currently read is left out of their list
  and their direct `GET` entirely (never shown with the field redacted, which would still confirm it exists).
  Proof: `test/saved-views-api.test.ts` ("shared view runs under the viewer's own permissions").
- [x] A filter on a field the viewer cannot see answers `filter_not_permitted`. Proof: `test/inquiry-api.test.ts`
  ("custom-field list filter"); also 400 when the field's type is not one PADR-053:297 allows as a list filter
  (`choice`, `number`, `boolean`, `date`, `datetime` — never `text`, which would put free text in a URL).
- [ ] **A6 drill-down numbers equal the list counts — PARTIAL.** The composition that closes this (reuse the
  list route's per-record authorization and field visibility for a drill-down cell) is proven in
  `test/proofs/a6-reporting.test.ts` ("A6 gap (a)"): for an unrestricted viewer the composed count equals the
  funnel rollup's count for the cell; a held Contact is correctly left out for a non-holder and correctly
  included for a holder; a `reports.view`-only viewer (no `inquiries.view`) gets nothing. What is **not** proven,
  by design (see owner decision below): `drillDownFunnel` itself (`src/platform/reporting/read.ts`) is
  unchanged and still has no per-record check — the composition lives only in the test. There is still no
  public HTTP route for drill-down (there never was one: nothing in `api/openapi.yaml` called it before this
  task either). `present()` (field visibility) is a closure private to `registerInquiryRoutes`, so the test
  cannot call it; it uses the same underlying field-catalogue projection logic by hand instead.
Isolation cases: saved views per tenant and user (RLS, private-view ownership, cross-tenant GET/PATCH/DELETE);
the custom-field list filter's Location scope, held-Contact exclusion and cross-tenant field id, on top of the
existing Inquiry isolation cases.
Reviewers: `isolation-auditor` (five rounds, final verdict SAFE TO MERGE: 7 findings on the first pass; round 2
confirmed those fixes and found one new required issue (N1) plus six low-severity follow-ups; round 3,
narrowly scoped to N1, found the round-2 fix for it was still wrong and named the real defect; round 4,
narrowly scoped to the real fix, found it correct plus one more required issue (a parameter-limit 500 on a
large tenant) and two low findings; round 5, narrowly scoped to round 4's three findings, confirmed all fixed
— see "N1, in three attempts" below for the full history), `migration-reviewer` (verdict COMMIT, two low fixes
applied).

### Owner decision: PARTIAL accepted for the A6 drill-down criterion (2026-11-10)
Earlier in this session the owner already decided the SCOPE question — no new public HTTP route for
drill-down in this task (dashboards, which would consume one, are M7). What was still open — whether that
leaves criterion 3 at an acceptable PARTIAL for M1-15 to be called finished, or whether it needs real
funnel-cell list filters built now instead (bigger than this task's plan) — the owner decided: **accept
PARTIAL**. M7 (when the real dashboard/drill-down UI is built) gets a named follow-up to wire an actual route
to the composition this task proved (`listInquiriesByIds` + `seeable()` + `present()` on a funnel cell's
candidate ids, proven in `test/proofs/a6-reporting.test.ts`). `docs/status/PROOFS.md`'s A6 row records this.

### What was built
- `src/platform/views/index.ts` (new): the saved-view platform capability. Saved views are greenfield — no
  prior table, module or design beyond PADR-036:52. A view stores `entity_type`, `name`, `filters` (jsonb: one
  `field_id` + `eq`/`gte`/`lte`, or a small per-entity allow-list of built-in keys from `SavedViewSchemas`,
  never both at once, never free text) and `shared`. CRUD commands + HTTP routes (`/v1/saved-views*`), all
  through `TenantTx`. `SavedViewSchemas` (each entity type's view permission + built-in filter keys) is injected
  from `src/app/main.ts`, since platform must never import a module.
- `migrations/current.sql`: `platform.saved_view` (standard RLS, composite FK to `iam.membership`, `version`
  for optimistic concurrency). Appended after the M1-14 block; `current.sql` stays uncommitted until the owner
  runs `db:commit` for both together (schema stays 27 — one pending schema number for the whole stacked file,
  not one bump per task; `src/platform/db/schema-version.ts` unchanged).
- `src/modules/inquiry/commands.ts`: `listInquiriesByIds` — the Inquiries among a candidate id set that the
  caller's Location scope lets through, reusing the same query as `listInquiries`. `visibleInquiryIds` — every
  Inquiry id in the caller's own Location scope, held ones left out by the same per-Location
  `retention_hold.view` rule `heldVisibleTo` applies elsewhere (the held Contact's own Location, via a join,
  not the Inquiry's); `seeable()` is still the exact, authoritative check on whatever this id set is used to
  fetch, since this function is only a candidate-set approximation ahead of a shared cap, never the final word.
- `src/platform/fields/index.ts`: `queryFieldIndex` gained an additive, optional `recordIds` parameter —
  restrict to these record ids, applied in SQL (one array parameter, `= any($1::uuid[])`, not one bind
  parameter per id — PostgreSQL has a 65535-parameter-per-statement limit, and a tenant-wide caller's candidate
  set can run into the tens of thousands) BEFORE the typed index's own row cap, never after. Existing callers
  (M1-03) are unaffected. Its clamp now allows 201, one past the published 200-row cap, so a caller can tell
  "more than 200 exist" apart from "exactly 200 exist" in one query. Its CONTRACT comment now says plainly that
  a caller whose own candidate set could exceed the cap MUST pass it, never intersect the plain result with a
  record-access check afterward. `heldAmong` (`src/platform/retention/index.ts`, a general-purpose helper used
  elsewhere too) got the same one-array-parameter fix, since it was called with the same large candidate sets.
- `GET /v1/inquiries` (`src/modules/inquiry/routes.ts`): new `field_id`/`eq`/`gte`/`lte` query params, filtering
  by one custom field's typed index. Refuses: a field whose type PADR-053:297 doesn't allow as a list filter;
  combining `field_id` with `cursor` or any other filter; an operator with no `field_id` or `field_id` with no
  operator; a malformed operand for the field's type. Computes the caller's OWN candidate Inquiry ids first
  (`visibleInquiryIds`) and passes them as `queryFieldIndex`'s `recordIds`, so the typed index's 200-row cap is
  spent only inside the caller's own scope, never on the field's raw tenant-wide match count — closing a real
  cross-scope side channel (see "N1, in three attempts" below: two earlier versions of this fix only reordered
  WHEN an ambiguity check ran, which never addressed the cap itself being applied before scope narrowing,
  inside the shared index query). Queries with `limit: 201` and refuses (400) when the caller's own matches
  exceed 200 — deciding on the typed-index result directly, which by then holds only this caller's own
  candidates, rather than on `seeable()`'s count (which could change between the two queries, or false-positive
  a caller whose own matches are exactly 200). Returns every one of the caller's own matches at once (no
  `limit`, `next_cursor` always null). There is still no cursor to resume a caller's own match count past 200 —
  a follow-up, not a leak.

### Reviewer findings and how each was resolved
`isolation-auditor` ran three times (findings compound across rounds; only the final state matters for what
shipped).
- **Round 1 (7 findings, 2 required before any merge):**
  1. HIGH: a `text`-classified custom field could be named as a list filter, putting its value — including
     health-tier free text — in a URL query string (both the Inquiry route and saved-view `filters`). Fixed:
     `assertListFilterable` (new, `src/platform/views/index.ts`) refuses any field whose type is not `choice`,
     `number`, `boolean`, `date` or `datetime` — PADR-053:297's own list — checked in both places, after the
     permission check so the 400 never leaks ahead of a 403. Confirmed `choice` stores the option's opaque id,
     never its label, so a choice value in a URL is not free text. M1-03's own `text` fields and tests are
     untouched (out of scope: changing what `filterable: true` means for the field-definition system itself).
  2. MEDIUM-HIGH: a shared saved view showed its stored filter values to a viewer who could not read the named
     field; `checkFilters` never checked the CREATOR's own grants (so a view could be saved on a field its
     creator could not read, and an archived field did not fail closed); `filters` accepted any key/value
     (room for free text under a made-up key); no permission gate on saved-view routes at all. Fixed: `filters`
     is now checked against a per-entity allow-list (`SavedViewSchemas`, ids or fixed enums only); `field_id`
     is checked via the field catalogue with the CALLER's grants (`catalogueFor` + `assertFilterable`, which
     also fails closed on an archived field); `getSavedView`/`listSavedViews` omit a view entirely — never a
     redacted-but-present field — when the viewer cannot read its field, and require that entity's own view
     permission to list, get or create at all.
  3. MEDIUM: the field-filter route broke `queryFieldIndex`'s own contract (paged on its limit alone, not after
     the Location/hold intersection); silently ignored other filters combined with `field_id`; could return a
     short or empty page while matches existed. Fixed: combining `field_id` with any other filter, `cursor`, or
     giving an operator with no `field_id` (or vice versa) is now 400; the full result is pulled, intersected
     with Location scope, and every survivor returned (never sliced by `limit`); a malformed operand is 400 via
     `parseFilterValue` + `typed()`, not a raw Postgres cast error.
  4. MEDIUM: the first A6 drill-down composition tests gave actors only `reports.view` (never `inquiries.view`,
     which the real list route needs) and hardcoded `locations: 'all'` instead of deriving it from
     `grants.locations('inquiries.view')` like the real route does — while rewriting this, also found the test
     file's permission catalogue never registered the Inquiry module's permissions at all, silently dropping
     every `inquiries.view` grant on load. Fixed: both, plus an explicit assertion that `reports.view` alone
     gets nothing; recorded as PARTIAL (see owner decision above) rather than claimed as full closure.
  5. MEDIUM: missing isolation tests (cross-tenant saved-view PATCH/DELETE; Location scope and the held-Contact
     check specifically on the field-filter path; cross-tenant `field_id`). Added to both test files.
  6. LOW-MEDIUM: a malformed filter value, a duplicate saved-view name and an oversized `filters` could surface
     as a raw 500 (Postgres cast/constraint-violation errors). Fixed: value parsing before querying; a `guarded`
     helper maps 23505/23514 to 400 on saved-view create/update, matching the existing pattern in
     `src/modules/inquiry/settings.ts`.
  7. LOW: the OpenAPI text claimed 404 for cases that are actually 403 or 400; a departed member's shared views
     have no cleanup path (left as a follow-up, not blocking); the work was uncommitted on `main` with no task
     branch (moved to `m1-15-list-filters-saved-views`).
- **Round 2** (re-review of the round-1 fixes): confirmed findings 1, 2, 3 (design), 5, 6, 7 fixed as described;
  found one new, required-before-merge issue from the fix itself (N1, below) plus six low-severity follow-ups
  (N2-N7). The six follow-ups, all applied: `checkFilters` now requires the same operator/field_id exclusivity
  the route enforces, so a saved view can never be unrunnable (`field_id_required`/`operator_required`/
  `field_id_exclusive`); `gte`/`lte` refused on `choice` fields too, not just `boolean` (no ordering over
  option ids); filter-value validation no longer applies the field's own `min`/`max` (valid for what may be
  *written*, not for what a filter may compare against); `listSavedViews` overfetches before the per-view
  visibility filter so a run of hidden views cannot silently shorten a page, and builds its field catalogue
  once per call instead of once per view; a PATCH that flips `shared` to `true` now re-checks `filters` against
  the owner's current grants even when `filters` itself is not in that PATCH body; the test comment claiming
  the held-Contact composition test "closes" the A6 gap was corrected. Not blocking (owner-noted, not fixed): a
  departed member's shared views have no deletion path; a saved view's free-text `name` is shared tenant-wide
  if it contains personal data (a UI hint or policy line is enough for now, not a code change).
- **N1, in three attempts — the first two were wrong.** The field-filter route's "possibly incomplete" check
  ran on the RAW typed-index match count (tenant-wide, no Location awareness) before the Location/hold
  intersection — a Location-scoped viewer could binary-search `gte`/`lte` to learn when a value's GLOBAL match
  count crosses 200, and the feature would permanently 400 on any value with ≥200 tenant-wide matches
  regardless of the viewer's own scope.
  - **Attempt 1 (wrong, named "N1" by round 2 above):** moved the ambiguity check to run on the viewer's own
    survivor count AFTER the Location intersection, but still before the held-Contact check. This IS round
    2's N1 finding; round 2 named the symptom (held records affecting the count) but not yet the cause.
  - **Attempt 2 (still wrong):** in response, moved the same check to run after the held-Contact check too
    (`seeable()`), on the theory that WHEN the check ran was the issue — the advisor consulted before this fix
    was called complete flagged the same held-Contact gap round 2 had already named, which this attempt
    addressed on its face but, per the next point, not for the real reason. A narrowly-scoped, independent
    `isolation-auditor` pass (round 3) rejected it anyway: the real defect was never about WHEN the check ran —
    it was that `queryFieldIndex`'s 200-row cap is applied INSIDE the shared index query, which sorts and
    truncates across the WHOLE TENANT before any Location or
    hold narrowing happens at all. A check that runs after that truncation cannot fix what the truncation
    itself already decided: whether one of the viewer's own, genuinely visible records survives the cap
    depends on how many records outside their scope sort ahead of it — sometimes it silently disappears from
    the result with no error at all, not just an occasional 400. The regression test at that point (199
    synthetic rows + 1 real one, exactly 200 total) did not catch this, because with exactly 200 total there is
    no truncation to begin with — everything fits in one page either way.
  - **Real fix, confirmed by a third, independent `isolation-auditor` pass:** `queryFieldIndex`
    (`src/platform/fields/index.ts`) gained an additive `recordIds` parameter that restricts the query BEFORE
    its row cap, not after (one array bind parameter, `= any($1::uuid[])`, not one per id — existing M1-03
    callers are unaffected either way). The route computes the caller's OWN candidate Inquiry ids first
    (`visibleInquiryIds`, new in `src/modules/inquiry/commands.ts`) and passes them as `recordIds`, so the
    typed index's cap is spent only inside the caller's own scope, so what comes back is never influenced by
    anything outside it (response TIME can still grow somewhat with the size of the caller's own scope, see
    the owner-confirm list — that is not a leak, since it depends only on the caller's own data).
    Proof: `test/inquiry-api.test.ts` ("a record outside the viewer's own scope can never crowd their own
    matching record out of the typed index's 200-row cap") — 250 synthetic index rows, deliberately given ids
    that sort before any real Inquiry id, would fill the entire 200-row cap and silently exclude the one real,
    in-scope match under either of the first two (wrong) fixes; the real fix returns it correctly regardless.
  - **Round 4 (confirmed the real fix) also found three more issues in it, all fixed in the same round:**
    - MEDIUM: `visibleInquiryIds` and `queryFieldIndex`'s `recordIds` both passed a large id array as one bind
      parameter per id, hitting PostgreSQL's 65535-parameter-per-statement limit (confirmed failing at ~65,000
      ids, reachable by an ordinary tenant-wide manager in a multi-year-old tenant) — a 500, not a leak, but an
      open medium that blocks merge under this project's release rule regardless. Fixed: both now send the id
      list as a single array parameter (`= any($1::uuid[])`, the pattern already used elsewhere in this
      codebase, e.g. `src/modules/contact/erasure.ts`).
    - LOW: `visibleInquiryIds`'s held-Contact exclusion used one tenant-wide `retention_hold.view` check
      instead of the per-Location rule `heldVisibleTo` applies everywhere else, so a viewer holding that
      permission at only ONE Location silently lost held Inquiries there too (a completeness loss, not a
      privacy issue, since the pre-filter can only ever be too conservative, never too permissive — confirmed
      by the reviewer). Fixed: joins to the held Contact's own Location and checks `retention_hold.view` there,
      matching `heldVisibleTo` exactly. Proof: extended the existing Location/held-Contact test with a holder
      granted only at the held Contact's own Location.
    - LOW: the ambiguity decision ran on `seeable()`'s count, which could (a) go stale if a hold changed
      between the two queries, and (b) false-positive a viewer whose own matches are exactly 200. Fixed:
      `queryFieldIndex` is now queried with `limit: 201` (its clamp raised from 200 to allow it) and the
      decision runs on that result directly (`matches.length > 200`), which by construction already holds only
      the caller's own candidates — exact, not approximate, and no second query involved.
  - The OpenAPI text and this write-up were corrected in the same round where they still overclaimed
    completeness or described a since-superseded version of the fix (the reviewer named each instance).
  - **Round 5** (narrowly scoped to the three round-4 fixes): verdict SAFE TO MERGE. Independently confirmed
    the array-parameter fix against a real database at 70,000 ids (reproduced the original 500 against the old
    shape first, then confirmed the fix); confirmed the per-Location hold check matches `heldVisibleTo` exactly,
    including its null-Location handling, and can only ever be MORE permissive than before in ways `seeable()`
    still correctly catches afterward (never reopening the original leak); confirmed the 200/201 boundary logic
    by reading the code (the test alone couldn't distinguish "decided on the index result" from "decided on
    `seeable()`'s result" for a viewer with no holds, since the two happen to agree in that case — the reviewer
    named this gap plainly rather than letting the test's existence imply more than it proves). Two low,
    optional test-coverage gaps named (a negative case for the per-Location hold check; a case that forces the
    index-count-vs-`seeable()`-count distinction with an actual hold in the mix) — the first was added
    (`test/inquiry-api.test.ts`, "retention_hold.view granted at a DIFFERENT Location"); the second was left as
    a documented follow-up given four prior rounds already on this one finding. One more low, applied in the
    same pass: `queryFieldIndex` now filters `recordIds` through `isUuid` first (`heldAmong` already did this),
    so a malformed id could never reach the SQL cast.

`migration-reviewer` on `migrations/current.sql`: verdict COMMIT. Two low fixes applied before any `db:commit`:
removed a redundant index (`saved_view_uq`'s leading columns already served it); added the `revoke all` before
grants, matching the M1-14 block's own pattern. Confirmed independently: RLS/FORCE/policy/grants correct on a
fresh apply, pure CREATE (no backfill needed, new empty table), rolling-deploy safe (an old build never
mentions `platform.saved_view`), one `schema_version` number for the whole stacked `current.sql` file is
correct as long as M1-14 and M1-15 are committed together as one `000027` — **owner-confirm item below**.

### Owner to confirm (not blockers; recorded for the owner's decision list)
1. The A6 drill-down PARTIAL decision above (accept PARTIAL + M7 follow-up, or close it now with real
   funnel-cell list filters — bigger than this task).
2. **M1-14 and M1-15 must be committed together as one `000027`.** If M1-14 is ever committed alone first,
   M1-15's `platform.schema_version()` must move to 28 before it can be committed afterward (today both share
   27, matching the one-pending-schema-number convention this project has used since M1-11).
3. Saved-view sharing is a single `shared` boolean (visible to anyone holding that entity's view permission),
   not per-user ACLs — the simplest fit for PADR-036:52.
4. A departed member's shared views can never be deleted (no cleanup mechanism built); a saved view's `name` is
   free text visible tenant-wide once shared (never in URLs, logs, or audit data, but shown in the UI to
   whoever sees the shared view) — worth a UI hint, not a code fix, for now.
5. PADR-004:164's "dependency report before archiving a field" (M1-03) is not extended to list saved views that
   reference the field — a gap for whoever builds that report next.
6. **The custom-field list filter has no pagination past 200 of the caller's OWN matches.** The 200-row cap
   (see "What was built" above) is now spent entirely inside the caller's own scope, so this is an honest
   usability limit, never a leak and never silent: a caller whose own matches reach 200 gets a clear 400, not
   an incomplete page shown as complete. Closing it (showing the rest) needs real cursor paging over the typed
   index (`src/platform/fields/index.ts`), not built in this task.
7. An owner who loses the permission for a field their own PRIVATE saved view names can still DELETE that view,
   but `viewerCanUse` now hides it from their own GET (same as any view they can no longer use) and `checkFilters`
   refuses any PATCH that touches `filters` or flips `shared` — only deletion stays open to them. No fix needed,
   just noting the shape.
8. The custom-field list filter loads every Inquiry id in the caller's own Location scope on each call
   (`visibleInquiryIds`), to keep the typed index's 200-row cap inside that scope rather than the whole tenant
   (closes N1). Fine at M1 scale; for a much larger tenant, pushing the scope restriction into the index query
   itself (a caller-supplied subquery, instead of a materialized id list) would scale better — not built here.
   Response time for this filter also grows somewhat with the size of the caller's own scope, not with
   anything outside it (no leak), worth knowing if it ever needs to be fast at a much larger scale.

### Evidence
- `npx vitest run` — 1162/1162 passed, repeated clean on a fresh run.
- `npm run ci` — all gates PASS, confirmed clean on multiple runs (lint, types, boundaries, repo rules,
  knowledge index, dependency audit, migrations + catalog, isolation suite/proofs/tests, web
  build/bundle/a11y/contrast/keyboard/network/rtl, telemetry privacy, OpenAPI lint). **Pre-existing, unrelated
  flakiness observed and investigated during this task**, under heavy resource contention in this local
  environment (this machine runs many background processes alongside the CRM's own test suite): (a) the
  vitest step occasionally hits PostgreSQL's local `max_connections=100` limit ("remaining connection slots are
  reserved for roles with the SUPERUSER attribute"), failing a different unrelated test file each time; (b) the
  web build and Playwright a11y step occasionally run 20-30x slower than normal and time out; (c) once, the
  telemetry privacy scan found empty capture files even though the preceding vitest run reported all green,
  consistent with the same resource pressure causing a test to silently skip writing its capture without
  failing its own assertions. (a) reproduced identically on a clean `main` baseline with none of this task's
  changes applied (confirmed via `git stash`), so none of this is caused by M1-15; none of it is previously
  documented in STAGE17's known reds, so it is flagged here rather than silently worked around or ignored.
- `docker run --rm tufin/oasdiff breaking` against `main`'s `api/openapi.yaml`: "No breaking changes to report."
- `node tools/checks/db-catalog.ts`: OK, after `npm run db:watch` applied the final `current.sql` (table
  dropped and re-applied once after the migration-reviewer fixes, to confirm a fresh-apply match).
- `npm run typecheck`, `npm run lint`, `npm run boundaries`: 0 errors. One new `useOptionalChain` lint warning
  this task introduced was found and fixed directly (`routes.ts`); lint's remaining warnings are pre-existing
  elsewhere in the repo, unrelated to this task.

## M1-16 Staff invite e-mail (closes A2 C3)
Status: done (merged to main 2026-11-03) · Depends on: — · Context: PADR-071, 039, `src/platform/identity`, `src/platform/mail`, PROOFS A2
Steps: staff invite creates a Membership and sends a one-time link through the mail component; the link is single-use and expires.
Acceptance:
- [x] A link used after the Membership is removed is refused (real link, not test-local). Proof:
  `test/identity-invite.test.ts` ("A2 C3: a real link used after the Membership is removed is refused").
- [x] A used or expired link is refused; the e-mail address never appears in logs or URLs. Proof: same file
  ("an expired link is refused; a new invite voids the earlier link", "no invite address or token appears in any
  log line"). Checkboxes corrected 2026-11-10 (Claude Code): the work was done and merged 2026-11-03 (PR #41) and
  `docs/status/PROOFS.md` already recorded A2 C3 as closed by M1-16, but these two boxes were left unticked.
Isolation cases: invite for tenant A cannot create a Membership in tenant B.
Reviewers: `isolation-auditor`.

## M1-17 Real change-feed endpoint and entity_type check
Status: done 2026-11-10 (Claude Code) · Depends on: M1-05 · Context: PADR-013, 043 (05c:220-251), 049, PROOFS A5
Steps: a real feed endpoint replaces the test-only route; `entity_type` gets a CHECK listing the M1 entities.
Acceptance:
- [x] An expired cursor answers 410 `cursor_expired` on the real route, and a read from the purge point continues.
  Proof: `test/proofs/a5-change-feed.test.ts` ("an expired cursor reaches the client of the real GET /v1/changes
  route..."), through `GET /v1/changes` (`src/platform/http/routes/changes.ts`, registered unconditionally in
  `src/platform/http/server.ts`).
- [x] Inserting an unknown `entity_type` fails. Proof: same file ("inserting an unknown entity_type fails the
  entity_type CHECK"); migration `000028` adds `change_entry_entity_type_check` listing the 10 entity types every
  module actually writes through `recordChange` (contact, consent, relationship, contact_merge, company, inquiry,
  referrer, task, deal, conversation) — confirmed against every call site by `migration-reviewer`.
Isolation cases: feed route per tenant, even with overlapping `seq` numbers and independent per-tenant purge
points (two tenants each get their own entries numbered from 1; a cursor valid for one tenant does not falsely
expire or leak into the other). Proof: same file.
Permission: new `changes.view` (tenant-scoped, no Location dimension — the feed has none) gates the whole route;
no per-entity-type or per-record visibility filtering yet (05c:229's "entries the client cannot see are skipped"
is a named gap, same shape as the A6 drill-down gap — see `docs/status/PROOFS.md` A5 row). `merged_into` is left
out of the response: `change_entry` never stores a merge's survivor id today (only `contact.contact.merged_into`
does, contacts only); adding it needs a join or a schema change, out of this task's scope. No scheduled purge job
exists yet (`purgeFeed` has no caller outside tests), so in practice nothing ages out until one is built — not
required by this task's acceptance criteria, which only needs the 410 mechanism to work.
Reviewers: `isolation-auditor` (SAFE TO MERGE; two low findings fixed: an over-bigint-range cursor now answers 400
instead of a database-overflow 500; the isolation test strengthened to prove overlapping seq ranges and
independent purge points, not just "the other tenant has zero rows"), `migration-reviewer` (COMMIT AFTER FIXES,
applied: the NOT VALID/VALIDATE comment corrected — in one transaction it buys nothing, acceptable only because
`change_entry` is empty or small pre-launch, future widenings must split across two migrations like 000018/000019;
the idempotency guard now also checks the constraint definition, not just its name, matching 000018's shape;
`FeedEntityType` is now a union of the 10 values in `src/platform/feed/index.ts`, so a forgotten CHECK widening is
a compile error, not a runtime failure).
Evidence: `npm run ci` green (13 gates), 3 consecutive full-suite green runs (1167/1167) plus 5 consecutive runs
of the new test file alone; `npm run typecheck`/`lint`/`boundaries` clean; `docker run tufin/oasdiff breaking`
against `main`: no breaking changes.

## M1-18 Staff UI: navigation framework and record screens
Split in two by the owner on 2026-11-10 (too large for one session and one pull request): M1-18a, then M1-18b.
Context for both: PADR-070 (accepted), 05f §7.1 #5, #23, #24 (English at launch; navigation framework first; generic default labels such as "Leads" for Inquiry, tenant-configurable), `docs/ui/DESIGN_SYSTEM.md`, `docs/ui/COMPONENT_POLICY.md`, `docs/build/TASKS-UI0.md` (navigation spec at 164-202).
Owner decisions 2026-11-10: labels are a front-end default map behind one function (a seam for tenant overrides; no backend yet, a stored override would need a decision record); the navigation config carries each item's `permission` key but hiding by permission waits until the browser has a permissions source (the API stays the one enforcement point, a screen the user may not open shows the designed "not permitted" state).

### M1-18a Navigation framework and shared record-screen kit
Status: done 2026-11-10 (Claude Code) · Depends on: M1-05 · Branch: `m1-18a-nav-framework`
Steps: one navigation config drives sidebar, bottom bar, breadcrumbs, routes and titles; the labels seam; the shared list and detail wrappers that map API outcomes to the designed states; tests first.
Acceptance:
- [x] One config (`apps/web/src/nav/config.ts`) drives routing, sidebar, bottom bar, breadcrumbs, document titles and the command palette. Proof: `apps/web/src/nav/config.test.ts` (19 tests: depth at most 4 and the check can fail; unique ids and paths; one leading slash and no `//` in any path or redirect; `:id` is the only dynamic segment; titles are fixed messages with no placeholders; permission keys exist in the real catalogue; record modules are top-level only; breadcrumbs; group redirects) and `apps/web/src/route-params.test.ts`. The `//` tests were written after a browser run found the bug (a nested path came out as `//settings/...`); with the old `join` three of them fail.
- [x] Entity words come only from the labels seam (generic defaults Contacts, Companies, Leads, Deals, Activities; no "Patients" or "Enquiries" in core). `nav/entities.ts` holds the defaults, `nav/labels.ts` (`label`, `entityLabel`) is the one place a message becomes text, and `nav/label-overrides.ts` is the seam for a tenant's own words (memory only, cleared on logout and tenant switch; 5 tests). Page titles and tab titles go through it too (review finding). `tests/nav.spec.ts` checks the sidebar and palette show the generic words.
- [x] The shared wrappers (`apps/web/src/records/`: `RecordDetail`, `RecordList`, `RecordProblem`, `useRecord`, `useCursorList`) show loading, empty, error (words, correlation id, working retry), not permitted (403), not found (404: unknown and not-yours give byte-identical text and never show the id), erased (410, no data) and merged (a real 301 from a real HTTP server is followed by the browser; the address moves to the survivor, keeps the tab, and a note says what happened; a redirect that cannot be read is an error, never another record's data under the old address). Proof: `src/records/outcome.test.ts` (10 tests) and `tests/record-states.spec.ts` (every state, retry, merged redirect, privacy, axe in light, dark and right-to-left) against the dev-only demo `src/gallery/mock-records.tsx`.
- [x] No personal data in URLs, titles or browser storage; axe has no serious or critical violation in light, dark and right-to-left on the new screens. Proof: `tests/nav.spec.ts` (addresses match ids and fixed words only; storage holds nothing but `crm-locale`; fixed titles; the not-found page never echoes the address) and the axe runs in both specs. `npm run ci` green (see Evidence).
Reviewers: `ui-reviewer` with screenshots in light, dark and right-to-left: no high finding; 4 medium and the cheap lows fixed (see below); the same reviewer re-checked every finding at the later commit 5c14587 and gave SHIP with no open high or medium finding (open lows: `useRecord`'s `screenPath` is still a free string, to derive from the config in M1-18b; the More button's active state is colour only; the unreadable-redirect error has no reference number). No backend, migration or OpenAPI change, so `isolation-auditor` and `oasdiff` were not needed (`git diff --name-only main...HEAD` shows only `apps/web/` and `docs/`).
Review fixes: titles now go through the labels seam (two messages joined at render); an unreadable merge redirect is an error (`resolveSurvivor`); every Settings page is reachable on a phone (the More sheet lists pages inside a module, shows the active page, and the More button shows when you are inside it); the command palette strings go through i18n; merged redirect keeps the tab; no nested `main`; collapse button has focus style and `aria-expanded`; section headings are sentence case; group crumbs are plain text; new axe and keyboard tests for the More sheet, the palette and the collapsed sidebar.
Evidence: `npm run ci` green on the final commit, 13 gates, 1197 tests (73 files) and 143 Playwright tests; web unit tests 76; bundle 213.6 kB of 250 kB JS and 10.9 kB of 50 kB CSS (gzip). I looked at the screenshots myself (light, dark, right-to-left, phone, every record state) and fixed what I saw: tab strip wrapped on a phone (now scrolls), error title repeated its description.
Named gaps (not built, on purpose):
- `permission` is carried by every nav item and tab but nothing is hidden by it: the browser has no permissions source (`GET /v1/auth/session` returns tenant, expiry and CSRF only). The API stays the enforcement point and a screen the person may not open shows the not-permitted state. Needs a permissions endpoint first (owner decision 2026-11-10).
- Tenant label overrides are a seam only: no stored labels or endpoint. A stored override needs a decision record (next number PADR-074) (owner decision 2026-11-10).
- Command palette list: axe `scrollable-region-focusable` is excluded for that one element in `tests/nav.spec.ts`. Focus stays in the search field (virtual focus; React Aria forces `tabindex=-1` on its list) and the arrow keys move and scroll it, so it works by keyboard, but axe cannot see that. Proved by keyboard in `tests/nav.spec.ts`: ArrowDown moves the highlight (`data-focused`), Enter opens the page and closes the palette, Escape closes it without navigating. Pre-existing UI0 component; a real fix needs a different list pattern.
- The merge-keeps-the-tab logic (`useRecord`) has no browser test; the demo screen has no tabs. It gets one in M1-18b when a real record screen with tabs exists.
- Strings use the local `msg()`/`t()` descriptors that `lingui extract` cannot collect (the UI0-09 open item S10, pre-existing). The new ids are in code, not yet in the catalogues.
- The top bar still has UI0 prototype content (a hard-coded "Marina" location list and "CRM Platform"); `src/gallery` mocks still say "Patient". Not touched.
- Dates, times and phones for record screens: the API already returns phones as `display` in the Location's format; a date helper with the Location time zone is M1-18b/M1-19 work.
- `.claude/rules/frontend.md` line 8 still says "Patients / Enquiries / Bookings" and contradicts decision #24 and the updated `docs/ui/DESIGN_SYSTEM.md` §6. It is under `.claude/`, so the owner needs to change it.
Found, a pre-existing ceiling (not a code failure): the full test suite peaks at 101 connections on the local PostgreSQL (`max_connections` 100, 97 usable), so `npm test` fails 1 to 10 tests at random ("remaining connection slots are reserved"). Measured: `main` in a scratch worktree failed 1 of 3 runs (peak 101); this branch failed in most runs in the same session (peak 101), and its suite has 3 more test files, none of which touch the database. Green runs exist on both. So the ceiling is pre-existing and this branch hit it more often here; I did not find a cause on the branch side. A higher `max_connections` in the local setup, or fewer test workers, would fix it; that is the owner's call. Also named in `docs/status/STAGE17.md`.

Owner decision 2026-11-11: M1-18b is cut into three slices, each its own branch and pull request, merged to `main` before the next starts: M1-18b (read-only lists, details, tabs), M1-18c (create and edit forms), M1-18d (dev sign-in, synthetic seed, real-API demo). Full scope (create and edit for all five types) and the seed script were the owner's choice; sign-in is wired into `src/app/main.ts` with a dev-only mailer.

### M1-18b Contact, Company, Lead, Deal and Activity screens (read-only)
Status: done 2026-11-12 (Claude Code) · Depends on: M1-18a · Branch: `m1-18b-record-screens`
Steps: list and detail screens, with their tabs, for each record type, built on the M1-18a kit, each with every designed state; date, money and Location helpers; Playwright mocks with synthetic records. Use `frontend-builder`.
Acceptance:
- [x] Each record type has a list and a detail screen (and its tabs) on the real routes, with loading, empty, error, not permitted and not found states, plus erased (410) and merged (301) where the API defines them. Proof: `apps/web/tests/records-contacts.spec.ts`, `records-companies.spec.ts`, `records-leads.spec.ts`, `records-deals.spec.ts`, `records-activities.spec.ts` and `records-review-fixes.spec.ts`; `src/nav/screens.test.ts` fails if a route of a record module has no screen. Only Contact can be merged: every 301 in `api/openapi.yaml` is under `/v1/contacts`, so the other four have no merge handling and no merge test. No Deal read lists 410, so there is no Deal erased test.
- [x] No personal data in URLs, titles or browser storage; every string through i18n; screens pass axe (WCAG 2.2 AA) in light, dark and right-to-left. Proof: the same specs (ids only in addresses, fixed `document.title`, storage holds only `crm-locale`, same-origin requests only, axe with no serious or critical violation in three schemes on every list, detail and tab, loaded and empty). `src/records/words.test.ts` fails if a message hand-writes a record word. Strings still use the local `t()` ids that `lingui extract` cannot collect (S10, unchanged).
- [x] A merge keeps the tab (`tests/records-contacts.spec.ts`: `/contacts/:old/deals` lands on `/contacts/:survivor/deals`, real 301 from a real HTTP server); `useRecord` derives the screen path from the navigation config (`entity` key, `nav/paths.ts`); dates and times use the Location time zone (`lib/format.ts`, 3 tests added for the zone suffix) and show a short zone name when it differs from the viewer's.
Reviewers: `ui-reviewer` with screenshots in light, dark, right-to-left and a 390 px phone, three rounds. Round 1: no high, 7 medium and 11 low findings; all medium and 10 of the 11 lows fixed (the end-edge scroll cue on list tables was skipped on purpose; Lead and Deal reason shows as "Closed by" because the API field is an enum). Round 2: all fixed, 2 new medium (long names cut off in the record header; Deal amount off-screen on a phone) and 3 low, all fixed. Round 3: SHIP, no open high or medium finding. Open lows: in Arabic `Intl.ListFormat` puts "و" before every part of a link name (use one translatable separator in the translation pass); list tables on a phone scroll sideways and cut off the last column (Location, Due).
Shared pieces built: `lib/format.ts` (dates and money in the Location zone), `lib/code-label.ts`, `records/` (`lookups.ts` with one stages hook, `load-more-table.tsx`, `display.tsx`, `filters.tsx`, `link-name.ts`, `contact-name.ts`, `activity-title.ts`, `close-reason.ts`), `screens/<type>/` (lazy modules and one `routes.ts` each), `nav/paths.ts`. `DataTable` got `showPagination` and `meta.hideBelowSm`; `RecordHeader` titles wrap instead of being cut off.
Evidence: `npm run ci`: 12 of 13 gates pass on the final commit; the web gate passed 510 Playwright tests (two clean full runs after the last fix); the database gate failed 4 of 1239 tests in that run (3 with the connection-slot message, 1 in `contact.test.ts` that I did not trace) and failed other tests at random in two further runs with the default worker count, the known connection-slot ceiling (STAGE17.md); `npx vitest run --maxWorkers=4` passed 81 files and 1239 tests. `npx vitest run apps/web`: 16 files, 122 tests. Bundle (gzip): entry chunk 130.0 of 150 kB, all JS 279.8 of 300 kB, CSS 11.1 of 50 kB. I read the screenshots myself and `ui-reviewer` read 395 more (light, dark, right-to-left, phone). Branch changes outside `apps/web` and `docs`: five test files with a lint-only change (comma operator), no backend, migration or OpenAPI change, so `isolation-auditor` and `oasdiff` were not needed.
Owner decisions this session: bundle gate became two budgets (entry chunk 150 kB, all chunks 300 kB; `apps/web/package.json`); full scope and a seed script, cut into M1-18b, c and d.
Found: (1) specs that opened a record route without mocking the API called the dev proxy on port 3000 and depended on whatever answers there (two other Node servers listen on it on this machine): `tests/fixtures.ts` now answers any unmocked `/v1` call with a fixed 500, and `nav.spec.ts` and `session.spec.ts` mock the record calls. (2) `npm run typecheck` does not cover `apps/web/tests`; `tsc -b` in `apps/web` (part of the web build) caught a type error the root check missed. (3) `npm run db:local` is the Linux cloud script; on this Mac the database starts with `docker compose up -d`.
Named gaps (not built, on purpose):
- No search or server-side sort on any list (the API has none; `.claude/rules/api-and-privacy.md` mentions `POST /v1/search`, which does not exist). The custom-field filter on Leads is not built.
- Rows carry ids only: Company contacts, Deal parties and Deal linked records show a role and a record word, never a name (API gap: the link needs a display name). Several rows with the same role read alike. No assignee or referrer names (no staff list; a referrer cannot be read by id).
- Custom-field labels are raw keys (no definitions endpoint); Task `type_code`, source category and company `role` are free codes shown through `codeLabel`.
- Stage history is shown newest first; the API sends oldest first (reversed on the client on purpose).
- Hiding by permission still waits for a permissions endpoint; a screen the person may not open shows the not-permitted state.
- Strings are English only; the Arabic and Hindi catalogues are empty (S10). A native speaker should check the joined link names once translated.
- `tests/screenshots.spec.ts` baselines exist only for Linux and were not run here.
- `.claude/rules/frontend.md` line 8 still says "Patients / Enquiries / Bookings" (the owner's file).
- For the owner's decision list: add a display name to the company link in the API; fewer test workers or a higher `max_connections` for the local database suite.

### M1-18c Create and edit forms for the five record types
Owner decision 2026-11-12: cut in two, each its own branch and pull request, merged to `main` before the next starts (M1-18c1, then M1-18c2). Full plan: M1-18c1 steps 1 to 3 and M1-18c2 step 4 below.
Steps for both: create and edit (merge patch with `If-Match`, 412 "reload and reapply", 428, idempotency key per submit, field errors under the field), lookups and pickers, status actions (stage change, deal close and reopen, task complete, reopen and cancel, company link and unlink). `useRecord` returns the etag. API gaps to record, not fill: no list of staff (assignee), task types, custom-field definitions, contact-point routes or search (a Lead, Deal or link is created from its parent's page).
Found 2026-11-12 (by reading the server): every write (create, PATCH, action, unlink) needs an `Idempotency-Key`, but `apps/web/src/api/client.ts` adds it on POST only and demands `If-Match` on DELETE, which the unlink contract does not take. Playwright mocks the API, so this would have stayed hidden until M1-18d. Fixed first in M1-18c1.
Forms open in a side sheet (no new routes); form state lives in the component only. Owner decision 2026-11-12: a confirm dialog before unlink, close deal and cancel task only (rule goes into `docs/ui/DESIGN_SYSTEM.md` in M1-18c2).

### M1-18c1 Client contract fix, form kit, Company and Contact forms
Status: done 2026-11-12 (Claude Code) · Depends on: M1-18b · Branch: `m1-18c1-form-kit`
Steps: (1) client sends `Idempotency-Key` on POST, PATCH and DELETE and requires `If-Match` on PATCH only, one key per submit; (2) `useRecord` returns the etag; shared submit helper (`records/write.ts`), error-code messages, 412 and 428 handling, field errors under the field; (3) Company create, edit, archive and restore; Contact create and edit (contact points on create only: `ContactUpdate` has none). Tests first; every form test asserts the request actually sent (method, `If-Match`, `Idempotency-Key`, `X-CSRF-Token`, body shape).
Acceptance:
- [x] Client unit tests prove the headers per method and the key rules. Proof: `apps/web/src/api/client.test.ts` (Idempotency-Key on POST, PATCH and DELETE, none on sign-in; If-Match on PATCH only; a different key per edit; the same key and If-Match on a network retry). Three of them failed against the old client first. `apps/web/src/records/write-rules.test.ts`, `read.test.ts` and `src/api/errors.test.ts` cover the key rules, the etag and the error codes (`npx vitest run apps/web`: 20 files, 167 tests).
- [x] Company and Contact can be created and edited (Company archived and restored) from the UI against the API contract, with field errors under the field, 400, 409, 410, 412, 422, 428 and 429 states; axe clean in light, dark and right-to-left; no personal data in URL, title or storage; nothing left after `clearClientState`. Proof: `apps/web/tests/forms-companies.spec.ts` and `forms-contacts.spec.ts` (every submit asserts method, path, `If-Match`, a UUID `Idempotency-Key`, `X-CSRF-Token` and the exact body; 412 Reload keeps the typing and shows the latest values for untouched fields; 428 is a mocked answer because the client cannot send a PATCH without `If-Match`; a double click sends one request; after 409 `record_merged` and 410 the sheet is locked with Close only; arrow keys in a phone field never change the primary entry; server errors stay with their entry; axe in light, dark, right-to-left and a 390 px phone). The web gate passed 605 Playwright tests. Request assertions are the only proof of the headers until M1-18d runs the real API.
- [x] Bundle gate stays inside both budgets (entry 170 kB, all JS 350 kB, gzip). Owner decision 2026-11-12 (multiple-choice, "raise both budgets"): the budgets went from 150 and 300 kB because the lazy form chunks made the bundler regroup shared code (a 59 kB react-router chunk moved into the entry chunk) while the real first load (entry plus the files it loads at start) stayed at 209.7 kB against 208 kB; five record types of forms need the room. Numbers in `apps/web/package.json` `size-limit`. Measured on the final tree: entry 159.5 of 170 kB, all JavaScript 295.5 of 350 kB, CSS 11.2 of 50 kB; real first load 209.7 kB (`index.html` entry plus its static imports, gzip). The gate still counts only the entry chunk, so about 50 kB of preloaded chunks are not measured by it.
Reviewers: `ui-reviewer`, two rounds with screenshots in light, dark, right-to-left and a 390 px phone. Round 1: 2 high (arrow keys changed the primary entry; budget, which was the owner's decision and not a defect), 6 medium and 5 low; all fixed or explained. Round 2: all round-1 items confirmed fixed, one new medium (a merged record's sheet still offered Save) and three low, all fixed in the last round; I read the locked, pending and primary-entry screenshots myself. A narrow verification by the same reviewer on the committed branch (not a third round) closed that medium and the three lows, re-ran the form and session specs (132 passed) and found no new high or medium finding: SHIP. `npm run ci` and my own screenshot check also came after the last fixes.
Evidence: `npm run ci`: 12 of 13 gates pass on the final tree; the database gate failed 1 of 1284 tests ("remaining connection slots", the known ceiling in STAGE17.md) and `npx vitest run --maxWorkers=4` passed 85 files and 1284 tests. Lint: the same 15 warnings as `main`, none added (the one format error in the step-1 test file was fixed). No file outside `apps/web` and `docs` changed, so `isolation-auditor` and `oasdiff` were not needed.
Found: (1) every server write needs an `Idempotency-Key` and the web client sent it on POST only (fixed in step 1); (2) `react-aria`'s pending button drops `aria-busy` and turns a submit button into a plain button while pending, which is how a double click is stopped; its hidden announcer image has no name once the button is gone, so axe excludes only that one element (`[role="log"] > [role="img"]`, `tests/support/forms.ts`); (3) the four `screenshots.spec.ts` baselines exist only for Linux.
Named gaps (not built, on purpose): no language list in the API (a short built-in list is shown; any other stored value is kept); no staff list (no assignee), no custom-field definitions (custom fields are not in the forms), no contact-point edit routes (a Contact's phones and e-mails can be set on create only); the server's plain `value` error for a phone cannot name an entry when there are several (shown in the form message); the date field is the browser's own, so in right-to-left it still shows Latin dd/mm/yyyy; Edit and Archive are on the overview headers only, not on the tab screens; "New" buttons show for everyone because the client has no permissions source (a 403 is shown in words); English strings only (the Arabic catalogue is empty, so full stops sit at the line start in right-to-left until it is translated); a locked sheet dims its fields only to 70%.

### M1-18c2 Lead, Deal and Activity forms, status actions, company link and unlink
Status: done 2026-11-12 (Claude Code) · Depends on: M1-18c1 (done, pull request #63) · Branch: `m1-18c2-lead-deal-activity`
Steps: Lead create (from the Contact's leads tab), edit, stage change with lost reason (`expected_version`); Deal create (from the Lead), edit, close and reopen; Activity create, edit, complete, reopen, cancel; company link and unlink; lookups for lost reasons, sources, referrers; confirm dialog before unlink, close deal and cancel task, and its rule in `docs/ui/DESIGN_SYSTEM.md`.
Acceptance:
- [x] Lead, Deal and Activity can be created and edited, and every status action works from the UI against the API contract, with the designed error states; axe clean in light, dark and right-to-left; request assertions as in M1-18c1. Proof: `apps/web/tests/forms-leads.spec.ts`, `forms-deals.spec.ts`, `forms-activities.spec.ts` and `forms-company-links.spec.ts` (every submit asserts method, path, `If-Match` where the route takes one, a UUID `Idempotency-Key`, `X-CSRF-Token` and the exact body; stage change and task complete send `expected_version` in the body; close and reopen deal, link and unlink have no version fence in the contract, so they have no 412 or Reload; field errors under the field, 400, 409 `record_merged` with its link, 410, 412 with Reload, 422, 428 (mocked), 429; confirm dialog before unlink, close deal and cancel activity with focus on the safe button, Escape ignored while sending; axe in light, dark, right-to-left and a 390 px phone). Unit tests: `status-rules`, `role-code`, `currency`, `write-rules`, `errors`, `format` (`npx vitest run apps/web`: 23 files, 207 tests).
- [x] The confirm rule is in `docs/ui/DESIGN_SYSTEM.md` ("Confirming an action"): one dialog naming the exact action, focus on the safe button, the safe button names what is kept when the action word is "cancel" ("Keep activity").
- [x] Bundle gate stays inside both budgets. Final: entry 159.64 of 170 kB, all JavaScript 319.3 of 350 kB, CSS 11.16 of 50 kB (gzip); the builder measured the real first load at 209.98 kB (c1: 209.7). The entry grew 0.12 kB; the new forms are lazy chunks.
Reviewers: `ui-reviewer`. Round 1: no high, 3 medium (close-deal error was not under its field; the Deal page showed the lost-reason code, not the tenant's label; "Cancel" sat next to "Cancel activity") and 7 low; all fixed except one low that is the known empty-Arabic-catalogue gap. Round 2 (same reviewer, 248 of 248 form-spec tests passed, fresh screenshots in light, dark, right-to-left and 390 px): all round-1 items confirmed fixed, no high or medium, three low (two screenshots taken before the focus ring showed, two wording slips in the confirm rule), all fixed afterwards and the two changed specs re-run (56 passed): SHIP.
Evidence: `npm run ci`: 12 of 13 gates pass; the database gate failed on a load flake each time (first run 4 of 1322 "too many clients already", second run 1 of 1324 `contact.test.ts` feed, which passes 3 of 3 alone) and `npx vitest run --maxWorkers=4` on the final tree passed 88 files and 1324 tests. Web gate: all Playwright specs passed (the last full gate run came before the final three small edits; the two changed specs were re-run, 56 passed). `node tools/orchestrate/run.ts done M1-18c2` says "task not found" because the script cannot read `###` sub-tasks (as for M1-18c1); its items were checked by hand: criteria ticked with evidence, status files updated, `PROOFS.md` unchanged (UI only), reviewers run with no open high or medium finding, commits small and by Seeram Sandeep. Lint: the same 15 warnings as `main`. No file outside `apps/web` and `docs` changed, so `isolation-auditor` and `oasdiff` were not needed.
Decisions made by the builder, for the owner to confirm: (1) "Change stage" is offered on every Lead, because the contract says moving to an open stage is the only way to reopen; (2) a Deal's lost reason is chosen from the tenant's lead lost reasons, because the Deal field is a free code with no list of its own; (3) the starting currency of a new Deal comes from a small country map (Locations have no currency); (4) activities created from the list default to "All Locations" (tenant-wide), so staff without a tenant-wide grant get a 403 in words: should the list default to the person's Location instead?
Named gaps (not built, on purpose): no staff list (no assignee), no custom-field definitions, no activity types (`type_code` stays `manual`), no referrer names and no referrer on a new Lead (the create body has no referrer field), no search (the company picker is paged with "Load more"), no currency on Location, no deal lost-reason list; close and reopen deal, link and unlink have no version fence; reopen deal and reopen activity run at once without a sheet; English strings only, so in right-to-left full stops sit at the line start until the Arabic catalogue is translated.

### M1-18d Dev sign-in, synthetic seed and real-API demo
Status: done 2026-11-12 (Claude Code) · Depends on: M1-18c2 · Branch: `m1-18d-dev-signin-seed` · PADR-071 checked first: accepted (05f §4 and §7.1 #7), so `src/app/main.ts` could be changed
Steps: wire the e-mail-code provider into the API with dev keys and a dev-only mailer (the code goes to a git-ignored local file, never to logs); `tools/dev-seed.ts` (`npm run seed:dev`): one synthetic tenant with Locations, a staff user with permissions and records of each type through the module commands. `tools/checks`, `.github`, `infra` and `.claude` are not touched.
Built: `src/app/compose.ts` (the API wiring moved out of `main.ts` into `composeApi` and `composeRuntime`, so tests and the seed run exactly what the API runs; the permission catalogue is built in one place), `src/app/main.ts` (starts it; sign-in is served only when both keys are set), `src/app/dev-mail.ts` (writes the newest code to a 0600 file, and only to reserved example addresses), config (`CRM_IDENTITY_HMAC_KEY`, `CRM_IDENTITY_ENCRYPTION_KEY`, `CRM_DEV_MAIL_FILE`), `tools/env.ts` (`setup:dev` adds random keys to `.env.local` once, never changes a value that is there, and sets the file to owner-only), `tools/dev/seed.ts` and `tools/dev-seed.ts`, `identity.tenantsForEmail` (tools and tests only), three settings readers exported from the Inquiry module (`listStages`, `listLostReasons`, `listSources`), scripts `dev:api`, `dev:worker`, `seed:dev` (they set `NODE_ENV=development` and load `.env.local`; `start:api` and `start:worker` are unchanged), `CRM_API_ORIGIN` for the web dev proxy (port 3000 and 5173 were taken on this machine by other processes).
Acceptance:
- [x] A person can sign in on the dev web app against the real API and see every record screen with seeded synthetic data. Proof, by hand in a real browser on 2026-11-12 (API on port 3100, web app on 5199, `.env.local` keys from `setup:dev`): asked for a code on the sign-in page, read it from `.local/dev-mail.txt`, signed in (the `__Host-` cookie works through the Vite proxy on localhost), then opened Contacts (8 rows), Companies (3), Leads (7), Deals (3), Activities (7) and the Contact tabs (Leads, Deals, Activities, Companies show the seeded rows) with no failed API call. Real writes through the forms all answered success: edit a Contact (PATCH 200), create a Company (POST 201), complete an Activity (POST 200, with the version fence), change a Lead's stage (POST 200). This is the first time the M1-18c headers (`Idempotency-Key`, `If-Match`, `X-CSRF-Token`) met the real server. Repeatable in CI: `test/dev-seed.test.ts` (7 tests) runs `composeApi` (what `main.ts` runs), seeds into a test database, signs in with the code from the dev mail file, lists all six routes with the right counts, seeds again and changes nothing, shows another tenant none of it (and A's record answers like an unknown one), checks the mail file is 0600 and that no code or address reached the log. It failed first for a real reason: the repeat check used `platform.tenant`, which `withPlatform` cannot see, so a second run made a second tenant and sign-in asked to choose one.
- [x] `isolation-auditor` finds no high or medium issue. Round 1: no high, one medium (the production guard refused only the exact value `production`, so a host with `NODE_ENV` unset or `prod` would have written real sign-in codes to a file) and six low. Fixed: the dev mail file is now accepted only when `NODE_ENV` is `development` or `test` (every other value refuses, tested for production, prod, staging, empty and unset), the mailer writes only to reserved example addresses (tested), `seed:dev` runs only in development or test, the dev scripts set `NODE_ENV` and `start:api` no longer reads `.env.local`, `.env.local` is made owner-only on every `setup:dev` (tested), the "nothing administrative" test now asserts the exact permission set, and the seed's comments say it writes no audit row for its role and is not atomic. Not changed: `tenantsForEmail` is exported from the platform's identity module (the comment says tools and tests only; a dependency rule would go in `tools/checks`, which needs your approval).
Reviewers: `isolation-auditor` (above); `ui-reviewer` on the real-data screenshots (light, desktop only: no UI source changed, dark, right-to-left and phone were covered in M1-18b and c): no high finding, verdict "ship after fixes" for the medium items below, which are design gaps in screens that already existed and are named here, not fixed.
Evidence: `npm run ci` on the final tree: 12 of 13 gates pass, including the web gate (852 Playwright tests passed); the database gate failed 1 of 1345 on a load flake, `erasure.test.ts` "a merge that commits during the erasure cannot leave the duplicate behind" (a 5-round race whose allowed-outcome list missed `merge_not_open` once; I changed neither erasure nor merge; it passed 3 of 3 alone; for the owner's list: that list may need the outcome, or the race is real). `npx vitest run --maxWorkers=4`: 90 files, 1345 tests passed after the last change (new: `test/dev-seed.test.ts` 7, `test/dev-settings.test.ts` 14). Three older tests that read `src/app/main.ts` as text to check the wiring now read `compose.ts` and also check that `main.ts` calls `composeApi` (`contact-merge`, `task-automation`, `inquiry-inactivity`). Lint: the same 15 warnings as `main`. Baseline on `main` at the start of the session: the database gate failed 1 of 1324 (`contact.test.ts` feed, the known load flake) and the web gate failed 4 of 852 (load timeouts of 5.4 s; the same four passed alone, 62 of 62).
Behaviour change to know: with both identity keys set in an environment, the API now serves `/v1/auth/*`. With no mail sender configured (until the first deployment) a code request answers 202 and logs `identity.mail_failed` (the intended loud failure).
Decisions made by the builder, for the owner to confirm: (1) the seeded person holds only the 11 record permissions (view and manage for the five record types, view Locations), no admin key (05f §7.2 wants a second factor for admins, which does not exist yet); `contacts.manage` also lets that person merge Contacts; (2) the first role is written with direct inserts in the seed because nobody holds `roles.manage` in a new tenant; (3) dev commands are `npm run dev:api`, `dev:worker`, `seed:dev` (the task text said `start:api`); (4) a seed that stops half-way is not repaired: reset the dev database.
Named gaps (not built, on purpose):
- From the UI review, in screens that existed before this task, for a UI follow-up: the Leads, Deals and Activities lists have no Contact column (Lead and Deal rows link on the stage word or the created date, so two rows can read alike); nothing marks an overdue open activity; the Lead and Deal pages show a link called "Open lead" next to a state called "Open"; the breadcrumb ends in the generic word "Contact" or "Activity", not the name; every Activity type reads "Manual"; the Created and Due columns show the year even in the current year. Low: source labels from the template mix casing ("Meta ads" and "WhatsApp ad").
- The seed writes only through commands, so the work items they enqueue (change feed numbering) wait until the worker runs (`npm run dev:worker`).
- No automatic test opens the real API in a browser: the browser run above was by hand (a Playwright spec against the real API would need the seed and both servers in the web gate, which is `tools/ci`, the owner's).
- `.claude/rules/frontend.md` line 8 and the other earlier gaps stay as in M1-18b.

## M1-19 Two-tenant demo: UAE and India packs
Status: done on branch `m1-19-two-tenant-demo` (Claude Code, 2026-11-12) · Depends on: M1-18b · Context: Q-053 (08b 60-67), `src/platform/locale`
Acceptance:
- [x] Two synthetic tenants (UAE and India) show correct phones, dates and age of majority on every M1 screen and API response.
  Evidence: `test/two-tenant-demo.test.ts` (13 tests, real API, real PostgreSQL: Locations carry 21/en-AE/AED and 18/en-IN/INR; the same number reads `050 123 4567` in the UAE tenant and `098765 43210` in the India tenant, the other country's number in international form; a person aged 20 is a minor in the UAE and an adult in India; the 21st and 18th birthday on 13 November counts at 20:30 UTC on 12 November because the Location day is used; no date of birth or no Location gives `is_minor: null`; another tenant's Location and Contact answer a byte-identical 404). `test/dev-seed.test.ts` (12 tests: both tenants seeded through the API composition, rupees and dirhams, phones, 19-and-a-half-year-old is a minor only in the UAE tenant). `apps/web/tests/two-countries.spec.ts` (16 browser tests, both countries, light and dark, right-to-left, axe). Web unit tests (225 in `apps/web/src`) cover day-first dates, GMT offsets, lakh grouping and the age words. Real-API demo by hand: `npm run seed:dev`, `dev:api` on 3100, web on 5199, both people signed in; screenshots in `.local/shots/m1-19-*.png` (git-ignored).
Reviewers: `ui-reviewer` (round 1: two medium, six low; both medium fixed, see below), `isolation-auditor` (no high or medium).
What changed:
- API, additive only (`oasdiff breaking` exit 0): `Location` gets `format_locale`, `currency`, `age_of_majority` (from its locale settings, else its country pack, so the numbers match the guardian rules; null only without both). `Contact` gets `is_minor` (true under the age of majority on the Location's own calendar day, false at or over it, null when it cannot be known: never adult by default). One helper, `minorStatus` in `src/modules/contact/relationships.ts`, uses the same rules as the guardian check.
- Seed: `tools/dev/seed.ts` is now data-driven (`MARKET_AE`, `MARKET_IN`); `npm run seed:dev` seeds both tenants (sign in as `dev.staff@example.invalid` for the UAE, `dev.staff.india@example.invalid` for India); a tenant already there is left alone. The same-age contrast person (19 years and 6 months, relative to the clock) is in both tenants.
- Web: `Place` (zone plus the Location's REGION) in `lib/format.ts`; `formatDate`, `formatDateTime`, `formatDateOnly` and `formatMoney` take it, `locations.placeFor()` gives it. The language stays the user's (an Arabic screen stays Arabic). Day first for India and the UAE in English, lakh grouping for rupees, a GMT offset (never IST or GST) when the viewer is in another zone. Contact detail shows an "Age group" line; a "Minor" badge sits beside the name in the list and in the record header.
Decisions made by the builder, for the owner to confirm: (1) the minor flag is derived on the server from the Location's own values, not on the client; (2) a Location without a settings row shows its pack's values (the same fallback `relationships.ts` already used); (3) the screens take the Location's region for formats but keep the user's language; (4) 18 (India) and 21 (UAE) stay the pack values marked `owner-confirm` in `packs.ts`: the owner's team confirms them, nothing here changes that.
Named gaps (not built, on purpose):
- `is_minor` is not tied to field visibility of `date_of_birth` in code (the date is never hidden from a caller who can read the Contact today); a comment in `src/modules/contact/routes.ts` says it must be omitted with the date if that ever changes.
- The Region applies to English only; with Hindi or Arabic catalogues (empty today) the grouping of digits for other language and region pairs needs a look (`hi-AE` groups lakhs).
- The Contact forms (date of birth input, deal currency list) still use the browser's date input and the small country map of M1-18c2; they do not read `format_locale` or `currency` from the Location yet.
- The "Minor" badge colour is 4.15:1 on a selected and hovered table row (AA is 4.5). Contacts have no row selection yet, so it cannot show today; give the badge its own background before selection is turned on.
- The app shell shows a placeholder user label ("Marina") for every tenant (existing, not part of this task).
- Seed phone numbers (`050 123 45xx`, `98765 435xx`) are in valid mobile ranges: harmless today, but make the dev outbound channel a no-op, or use numbers that cannot be delivered, before messaging runs in dev.
- No test pages `/v1/locations` with a cursor as a Location-scoped caller after the join change (the existing A1 API proof covers the basics).
- Known intermittent reds, not from this task: the connection-slot failure of the full suite (STAGE17.md), and `tests/forms-contacts.spec.ts` "409 record_merged ... read again" once under load (passes 3 of 3 alone). The four `screenshots.spec.ts` tests need macOS baselines that do not exist; the gate leaves them out (`--grep-invert screenshots`).

## M1-20 Proof re-runs and PADR-073 closure
Status: done, one criterion PARTIAL (A2 and A11 wait for the owner's decision), on branch `m1-20-proof-reruns` (Claude Code, 2026-11-12) · Depends on: M1-09, M1-12, M1-15, M1-16, M1-17 · Context: PADR-073 points 3 and 6, `docs/status/PROOFS.md`
Steps: re-run A1 (every new table), A5, A7; bring A2, A3, A5 and A11 to PASS, or tie each remaining gap to a named task in a later milestone.
Acceptance:
- [~] PARTIAL: `PROOFS.md` shows PARTIAL with each remaining gap named to a later task for A3 and A5; A2 and A11 each keep one gap that needs the owner (an amendment or a task), so they are not closed. Evidence listed.
  Evidence: section "M1-20 re-run and labels (2026-11-12)" in `docs/status/PROOFS.md`. `npx vitest run --maxWorkers=4`: 92 files, 1381 tests passed; proof files 12 files, 225 tests; A5 five runs of 13 tests, all green. A1: the 36 tables of migrations 000013-000028 each checked against `test/` (catalog check plus a cross-tenant test). No proof is PASS: A3, A5 and A7 are "PARTIAL – criteria met except milestone-bound gaps" with each gap tied to an exit item (M3, M8, M10, M11, M14); A2 and A11 stay PARTIAL (owner decision): the A2 test shows a running handler still delivers, and the Keycloak part of A11 has no amendment or task.
Reviewers: `independent-reviewer` (round 1: one high, three medium, four low; the label of A11 went back to plain PARTIAL, the A2 and A5 text, the stale A2 C3 cell and the counts were fixed). No code changed; only status files.
Owner actions this task leaves (none blocks M1-21, but A2 and A11 are not closed until you decide): (1) A2: record an amendment narrowing "a job started before removal delivers nothing" to queued and new items, or ask for a task that cuts a running handler off. (2) A11: record an amendment for the Keycloak events while Keycloak is unused, or bind them to a task. (3) A1: confirm the `ROUTER_COLUMNS` change to `tools/checks/db-catalog.ts` (S17-24) was approved.
Note: the default 11-worker full run failed two tests (`contact.test.ts` feed numbering, `erasure.test.ts` merge race); both passed at 4 workers (the known load flake, STAGE17.md).

## M1-21 Exit verification and stage close
Status: done on branch `m1-21-exit-verification` (Claude Code, 2026-11-12); the M1 close itself waits for the owner's decisions on A2 and A11 (PADR-073 point 6, `docs/status/M1-CLOSE.md`) · Depends on: all above · Context: c14 119, `/stage-close`
Acceptance:
- [x] API and UI demo per record type. Evidence: real API and real web app (seeded UAE and India tenants, `npm run seed:dev`), Contact, Company, Lead, Deal and Activity each opened as list and detail in both tenants in the browser (10 of 10 cells), plus a create form and a stage change in the UAE tenant; API list and get for all five types in both tenants (200), another tenant's id 404 for all five, a real merge (loser 301, PATCH 409, other tenant 404). Screenshots in `.local/shots/m1-21-*.png` (git-ignored); scripts `.local/m1-21-api.sh`, `.local/m1-21-api2.sh`. Defects found are named gaps below.
- [x] Contract tests include merged 301/409 and erased 410. Evidence: an audit of every route (matrix by the `context-scout` agent) found only Contact can be merged or erased; every other type meets that state through Contact-keyed lists (301/410), writes that name a Contact (409/410) and writes on a child record (410). The missing cells are now tested over HTTP in `test/m1-exit-contract.test.ts` (20 tests, 2 of them added after the review: merge propose and confirm, hold place and release, hold history, erasure of a merged Contact, Referrer create, Conversation link, attendee links, Task and Deal writes, Company unlink), `test/company-api.test.ts` and `test/retention-api.test.ts` (301 for the Company list and the hold history, and the hidden-survivor cases: another Location, a held survivor), each with mutation checks (removing the check fails the named test; the Deal party and subject-link cells were mutation-checked after the milestone review found them uncovered). Four real defects found and fixed: (1) `PATCH`, `close`, `reopen`, the subject links and the party add and remove of a Deal answered 200 for a Deal whose Contact was erased (now 410: `lockDealAndContact`, and `lockPrimaryContact` in `parties.ts`, the Contact locked before the Deal, two Contacts in id order, one re-read when a merge moved the Deal in between; `PATCH` racing a merge and `close` racing an erasure in `test/deal-isolation.test.ts`, 5 rounds each, the wrong lock order fails the merge race with a deadlock; the close and erasure race only proves the Contact is locked, not the order); (2) `GET /v1/contacts/{id}/companies` answered 409 for a merged Contact (now 301 to the survivor, only when the caller can see it); (3) `GET /v1/contacts/{id}/retention-holds` had no merged or erased check (now 301 and 410). OpenAPI says so (additive: oasdiff exit 0). One test was wrong, not the product: the erasure and merge race test did not allow 409 `merge_not_open`, which an erasure produces when it closes the proposal first (fixed in M1-20, PR #67).
- [x] A1 covers every new table; `npm run ci` is green. Evidence: A1 in `docs/status/PROOFS.md` (M1-20: the 36 tables of migrations 000013-000028, each with a cross-tenant test and the catalog check); `npm run ci` 13 gates green, 93 test files and 1406 tests (2026-11-12, after the last code change).
- [x] Erasure clears records, typed index, audit values and import archive (the last as far as it exists: there is no import tooling before M12, so only the detached archive rows the erasure code already clears are proven; M12 adds its own archive and re-runs this scan). Evidence: M1-09 (`test/erasure.test.ts`: a scan of every table of the database for the name, phone and e-mail, a mutation case; the typed index, search entries, audit values and the detached archive rows go with the person; the ledger entry stays). No import tooling exists before M12, so "import archive" is the table the erasure code already clears; M12 adds its own archive and re-runs this scan.
- [x] UAE and India demo is shown. Evidence: M1-19 (`test/two-tenant-demo.test.ts`, `apps/web/tests/two-countries.spec.ts`) and the M1-21 browser walk above: dirhams with day-first dates and 050 phones in the UAE tenant, rupees with lakh grouping and 098765 phones in the India tenant, the "Minor" badge under 21 and under 18.
- [x] `/stage-close M1` run; status files match `git log`. Evidence: `docs/status/M1-CLOSE.md`; `docs/status/STAGE17.md`, `docs/status/PROOFS.md` and this file updated in the same change. Not a close: the owner's decisions on A2 and A11 are still needed (PADR-073 point 6).
Reviewers: `isolation-auditor` (no high; two medium test gaps and four low, all fixed or noted in code comments), `independent-reviewer` (milestone review 2026-11-12: verdict "M1 may not close yet" — branch not pushed, A2 and A11 not tied to a task, two test gaps and the party writes; all but the two owner items fixed here), `context-scout` (contract matrix).
Named gaps (not built, on purpose; each is in the owner list in `docs/status/M1-CLOSE.md`):
- The top-bar location switcher (`apps/web/src/components/layout/top-bar.tsx`, `LocationSwitcher`) is hard-coded to Marina, Downtown and JBR in every tenant; the India tenant shows a UAE clinic. UI0 leftover, same family as the placeholder user label.
- Screens: India times show no zone label while UAE times show GMT+4 (the viewer is in the Location's zone, so nothing is wrong, only inconsistent); Lead and Deal list rows have no person name (the link text is the stage or the date); breadcrumbs end with a generic word; the "Open lead" link reads like the "Open" badge; `/favicon.ico` answers 404 on the sign-in page.
- Single-record `GET` of an Inquiry, Task or Deal of an erased Contact is not pinned by any test; the Inquiry `GET` lists 410 in `api/openapi.yaml` while the Conversation read stays 200 by design. Decide which, then test it.
- Other-tenant answers on the weaker routes are checked by status and code, not byte-identical (saved view `PATCH` and `DELETE`, `POST /v1/referrers`, referrer assign, company link, task create with a foreign id).
- `lockDealAndContact` is raced for update and close only; reopen and the subject links share it but have no race of their own.
- The default 11-worker full run fails 1 to 3 tests at random on this machine (STAGE17.md known red); at 4 workers and in the last full `npm run ci` it passes.
