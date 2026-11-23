# M5 close note — Meta lead ads and hosted forms (2026-11-23)

Branch `m5-lead-ads`. M5-01 to M5-03 are merged into `main` (PR #93); everything after is on PR #94 (open). Task file:
`docs/build/TASKS-M5.md`. **M5 is not complete**: the simulator half is built, M5-04 and M5-07 are blocked on the owner
(section 4). No `prod` release.

## 1. What was built

| Task | State | In short |
|---|---|---|
| M5-01 | done | Meta facts from Meta's documentation (`docs/status/META-LEADADS-FACTS.md`); own-words check asked, not counted |
| M5-02 | done | `LeadAdsChannel` (provider-neutral), the simulator, the Graph client over a local fake, one contract suite |
| M5-03 | done | `GET /webhooks/meta` handshake, `CRM_META_*` configuration, the real hourly sweep lister, registered in the API and the worker |
| M5-04 | **blocked** | Page connect needs the owner's `tools/checks/` approval (items 2a, 2b); the table (block 13c) is ready in `.local/blocks-13c-13d.sql` |
| M5-05 | partial | `inbound.form_field_map`, `inbound.unmapped_answer` (pending block 13), the store, erasure and merge, admin routes. Not built: reading a Meta form's questions (new questions appear only after a lead answers them) and the admin alert on a new unmapped field; "a renamed label keeps its mapping" has no test |
| M5-06 | done (simulator) | A Meta lead becomes a Contact and a new Inquiry with attribution; identity by phone or e-mail only; erased people refused; a known person's new phone or e-mail added; consent only on the point the ticked box names; mapped custom values on unrestricted fields; outcomes counted; a failing vendor waits hourly, never dead-letters |
| M5-07 | **partial** | The submission reader, honeypot, fill time and enforced limits are built; the public route needs `tools/checks/` item 2c |
| M5-08 | done | `POST /v1/form-submissions` for service clients with `forms.submit`; a submission becomes a Contact and an Inquiry (source website); its answers are kept apart from the inbox and deleted once processed (block 13e) |
| M5-09 | partial | The Lead forms page: website forms, key and embed code, the mapping screen and the unmapped list (75 Playwright tests from 50 definitions, 18 unit tests); the Meta half waits for M5-04 |
| M5-10 | partial | A1 for the M5 tables (`test/proofs/a1-m5-coverage.test.ts`, 8 tests); A10 Meta half criterion by criterion in `docs/status/PROOFS.md` ((c), (g) and the live proof wait) |
| M5-11 | this note | Independent milestone review done (section 2) |

## 2. Reviews

Independent reviews of M5-02 (three rounds) and the M5-06/M5-07 pure parts (three rounds); isolation audits of M5-03,
M5-05 and M5-06/M5-08 (two rounds each); migration review of block 13; UI review of M5-09 (three rounds); the
independent milestone review. The milestone review found two highs (the inbox payload grant had turned an A10 proof
red; leads could end in unwatched dead letters) and three mediums (a known person's new phone dropped; the sweep and
processing never run together; two M5-05 steps not built): the first four are fixed and tested, the last is listed in
section 3. Low items left open by choice are in TASKS-M5.md.

## 3. Gaps, critical first

1. **Meta leads are not processed in production** until M5-04 resolves a Page to its connection: they wait, and the
   hourly sweep has no first caller (M5-04's connect schedules it). Do not set `CRM_META_*` before M5-04.
   **`main` already serves `/webhooks/meta` when `CRM_META_*` is set and only marks Meta entries processed** (PR #93
   predates the lead path): the variables must not be set on `main` either.
2. ~~Leads that cannot be processed are not listed or alerted~~ **built 2026-11-23 late**: `GET /v1/integrations/lead-attention`
   lists Meta leads and website submissions still unprocessed after 15 minutes (dead or waiting, with the code), and every
   inbox entry committed as dead writes `inbound.inbox_dead_lettered` on the operations log (also when its retries ran
   out). Still missing: a screen on the Lead forms page and an in-product notice to the clinic; the counter is not
   exported anywhere yet (as every alert counter today).
3. **The public hosted-form route (M5-07) is not built**; website forms work only server-side through a service client,
   and no product screen issues service clients to a tenant yet. The embed snippet points at the planned address.
4. ~~Meta form questions are never read~~ **built 2026-11-23 late**: read after each hourly sweep (block 13g), listed
   before any lead answers them and said once on the operations log (no in-product notice to the tenant admin yet); runs
   in production only once M5-04 connects a Page.
5. Re-mapping a field to a `contact` target does not re-run identity resolution for leads already processed.
6. A dead-lettered website submission keeps its answers in `inbound.hosted_submission` with no Contact link: an erasure
   cannot find them until the dead letter is handled (a retention purge is needed).
7. The browser cannot learn the caller's permissions, so no settings page has a view-only state.
8. Live Meta is unproven: the standard field keys, `adset_id`/`campaign_id`/`is_organic` on the single-lead read, the
   page-forms edge, error codes and usage headers come from documentation and the fake only (facts file section 6).
9. The web bundle is 474.8 kB against the 420 kB limit (464 kB before M5; the owner decides).

## 4. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Split the pending migration: commit 000039 (M4, blocks 1 to 12) and make block 13 (M5, now 13a to 13g) 000040. **000040 must set `schema_version` to 40, and `SUPPORTED_SCHEMA` in `src/platform/db/schema-version.ts` must become `{ min: 40, latest: 40 }`** (this build reads `inbound.form_question`; migration review 2026-11-23 late) | Do it now (steps on PR #94); the agent's `db:commit` is refused by the permission system |
| 2 | The three `tools/checks/` edits (connector writes for the Page connection, a second connector file, the router's hosted-form read) | Approve; they unblock M5-04 and M5-07 (diffs on PR #94) |
| 3 | The coverage proofs count every pending table as their own (`a1-m3`, `a1-m4`, `a1-m8` red) | Approve the fix on PR #94: count pending tables only while the milestone's own migration is uncommitted |
| 4 | A list and an alert for leads in the dead letters (gap 2) | Built (API and alert); a screen follows. Later: a partial index on `platform.work_item (tenant_id, ref_id)` and a work-item purge when the table grows |
| 5 | The hosted-form fill time is reported by the browser (stops naive bots only) | Ship with honeypot + enforced limits; a server-signed render token if spam is seen |
| 6 | Location of a lead whose clinic answer is unknown | Built: no Location from the answer; the Inquiry goes to the Contact's Location, else the tenant's **first (oldest)** Location, and the answer is listed. Confirm, or ask for a "staff picks the Location" queue |
| 7 | A name alone does not identify a person (no Contact without a phone or e-mail) | Confirm |
| 8 | The web bundle limit (474.8 against 420 kB) | Raise "all JavaScript" to 480 kB (all new code is lazy; the entry chunk is unchanged) or cut code |
| 9 | Start the platform's Meta app, business verification and App Review | Now (they take weeks) |
| 11 | Drop the scratch database `crm_audit_lateral_scratch` in the local `crm-platform-postgres-1` (synthetic data; made by the isolation audit to measure the lead-attention query; the guard hook refused the agent's drop) | `docker compose exec postgres dropdb -U postgres crm_audit_lateral_scratch` |
| 12 | A Page with more than 50 active forms has only its first 50 read for new questions; each hourly sweep re-reads every form | Accept for launch; read only new or changed forms (or less often) before many Pages are connected |
| 10 | Merge PR #94 | After items 1 to 3; M5 is released to `prod` only when M5-04 and M5-07 are done |

## 5. Final run

`npm run ci` on the branch, run alone (2026-11-23 evening):

- PASS: lint, types, repo rules, knowledge index, dependency audit, migrations + catalog (from empty), web build,
  telemetry privacy test (app log, metrics, traces, errors, postgres covered), OpenAPI lint.
- boundaries: one import cycle in the Lead forms page; fixed after the run (commit "the list path lives with the
  words"), `npm run boundaries` green.
- isolation suite, proofs, tests: 3,493 passed, 10 failed. Seven were the known connection-limit flake ("too many
  clients", three times in the log): `messaging-send-fixes`, `messaging-templates-fixes`, `a1-m2-coverage` and one
  `a1-m8` case pass at `--maxWorkers=3`. Three are the known coverage reds (`a1-m3`, `a1-m4`, `a1-m8`: they count every
  pending table as their own; owner item 3).
- web bundle budget: red, known (474.8 against 420 kB; owner item 8).
- web a11y and the other browser checks: 2 failed of about 1,860 (`inbox.spec.ts:645` timed out, `records-activities
  .spec.ts:92`); both pass alone; the 75 Lead forms tests pass.

**Run of 2026-11-23 late (after gaps 2 and 4), on `562c130`; lint, types, boundaries and repo rules re-run green on `c677b18`.** `npm run ci`: PASS lint, types, boundaries, repo rules, knowledge
index, dependency audit, migrations + catalog, web build, OpenAPI lint. The test stage ran while a reviewer ran its own
full suite (connection limit): re-run alone at 3 workers, 3,521 passed and 3 failed, the known coverage reds (`a1-m3`,
`a1-m4`, `a1-m8`, owner item 3). Privacy scan after that re-run: OK (app log, metrics, traces, errors; the PostgreSQL
log capture was empty, so that channel was not covered). Browser checks: 6 timed out under that load and all pass alone
(9 tests). Web bundle: red, 476.91 kB against 420 kB (entry chunk 138.36 kB against 170); this work added no web
runtime code (only generated API types). oasdiff against `origin/main`: no breaking change.
