# M5 close note — Meta lead ads and hosted forms (rewritten 2026-11-28)

Task file: `docs/build/TASKS-M5.md`. M5-01 to M5-08 were merged into `main` by pull requests #93 to #98 (the last one,
#98, is M5-07). The rest of M5 is on the branch `m5-gap6-answer-purge` (a pull request is raised from it): the close-note
gap 6 purge, the three open lows of M5-04, the Meta half of the Lead forms page (M5-09), the A10 proof rows (M5-10), the
exit demo (M5-11) and two product defects the demo found (D1, D2). **Everything M5 promised is built and runs on the
simulator. What is not proven is live Meta (owner item 3 below) and migration 000040 is not committed yet (owner item 1).**
No `prod` release.

## 1. What was built

| Task | State | In short |
|---|---|---|
| M5-01 | done | Meta facts from Meta's documentation (`docs/status/META-LEADADS-FACTS.md`); own-words check asked, not counted |
| M5-02 | done | `LeadAdsChannel` (provider-neutral), the simulator, the Graph client over a local fake, one contract suite |
| M5-03 | done | `GET /webhooks/meta` handshake, `CRM_META_*` configuration, the real hourly sweep lister, registered in the API and the worker |
| M5-04 | done | Connect, reconnect, pause, resume and remove of a Facebook Page as asynchronous requests, the Page resolver, the request sweep. Its three open lows are fixed (2026-11-28): a connect that dies after its claim is undone, a held token is never deleted, a dead request sweep is re-armed (`test/leadads-page-request-lows.test.ts`) |
| M5-05 | done | Form maps, unmapped answers, the Meta form questions read after each sweep, admin routes |
| M5-06 | done | A Meta lead becomes a Contact and a new Inquiry with attribution; identity by phone or e-mail only; consent only on the point its box names |
| M5-07 | done | The public hosted-form route with CORS, enforced per-form and per-source limits, the key lookup through the router role |
| M5-08 | done | `POST /v1/form-submissions` for service clients (`forms.submit`) |
| M5-09 | done | The Lead forms page: website forms, key and embed code, the mapping screen and the unmapped list; **the Meta half (2026-11-28):** connected Facebook Pages with health and last success, connect, reconnect, pause, resume, remove, default Location, every state designed; the Integrations overview now links Meta Lead Ads and Website forms to it |
| M5-10 | done on the simulator | A1 for the M5 tables; the A10 Meta half criterion by criterion, (c) and (g) now PASS (`docs/status/PROOFS.md`); the live Meta proof is the owner's |
| M5-11 | done on the simulator | `test/m5-simulated-day.test.ts`: one story, 28 checks, run three times green; independent milestone review in section 2 |
| Gap 6 | done | Website answers that never became a Contact are deleted after 30 days, warned from day 23, said on the operations log; rows still being processed are never purged (`test/hosted-answers-purge*.test.ts`, `test/proofs/a1-m5-answer-purge.test.ts`) |

Two product defects the exit demo found and that are fixed: **D1** the Page's default Location was never used (every
lead went to the tenant's first Location); **D2** nothing wrote the Page's health or last success after the connect
(the Pages list could never show a rejected token). Both have tests that failed first.

## 2. Reviews

Earlier rounds (M5-02, M5-03, M5-05 to M5-08, the migrations, three UI rounds of the website-forms half, the M5-04 and
M5-07 isolation audits and their fixes) are recorded in `docs/build/TASKS-M5.md`. In this last stretch (2026-11-28):

- Isolation audit of the purge: no high or medium; follow-ups (one clock for storage and retention, a failed re-arm is
  said) fixed.
- Isolation audit of the M5-04 lows, the Page health and default-Location commands, the sweep change and the demo: **no
  high or medium; SAFE TO MERGE once migration 000040 is committed.** Low 1 (a late sweep attempt moving the stamp
  backwards) is fixed and tested. Left by choice: (2) a connect that finished but was dead-lettered by a timeout before its
  request ended is undone (staff connect again; nothing leaks), (3) `storeHostedAnswers` takes its time as an optional
  argument (the existing proof calls it without), (4) the "health not written" line carries the route id but not the
  tenant id.
- UI review of the Meta half: no high; four mediums (focus after a Reconnect and after a connect from the empty state,
  an unconfirmed remove that is easy to lose, the Remove text on waiting leads) and fourteen lows, all fixed except a
  shared callout component (three pages keep their own copy). The builder could not reproduce the focus fall with the old
  code, so its two new focus tests prove the end state, not the fix.
- **UI re-check (2026-11-28, after the fixes):** the reviewer re-read the code, specs and screenshots and marked all four
  mediums CLOSED, no high or medium open. Two lows remain by choice: (1) a request that ends during a sheet's exit animation
  (about 200 ms) moves focus to the first usable button of the row, or the new Page's name, instead of back to the button
  that opened the sheet; (2) a remove that ends during the dialog's exit animation checks focus before the exit is over,
  so focus can end on the page. Fix later: try the opener first, and wrap that check in the same wait.
- **Independent milestone review (a reviewer who did not write the work; checked claims against evidence, ran no database
  test).** It found no isolation hole, no token leak, no unwatched lead loss and no critical gap, and confirmed that the
  three exit sentences and A10 (a) to (g) have real evidence on the simulator, including the two criteria changed to
  PASS on 2026-11-28 ((c) and (g)). It found **four mediums and eight lows; all four mediums are fixed**:
  M1 the default-Location wiring was not tested in the real composition roots (now `test/m5-composition.test.ts`, which
  turned red when the worker's line was removed); M2 acceptance boxes ticked without evidence and the five proof runs
  not recorded (boxes now carry evidence; five runs recorded in `PROOFS.md`); M3 this note was unfinished (this section and
  section 5); M4 this note misdescribed `main` and the pending migration (section 4, item 1). Lows: L1 to L3 and L6
  fixed in the docs, L4 fixed in code (the Page health write is fenced by attempt), L5 (`inbox.received_at` comes from the
  database clock, so the 15-minute attention threshold is compared across two clocks; the demo sets its clock to 2032
  to get around it) and L8 (answer rows that exist before this code get no purge until that tenant's next submission) are
  open and listed in section 3, L7 (checks never shown to fail on purpose) is partly closed: the composition test and the
  stamp test were broken on purpose and went red; the two UI focus tests prove the end state only.

## 3. Gaps, critical first

1. **Live Meta is unproven.** The standard field keys, `adset_id`, `campaign_id`, `is_organic` on the single-lead read, the
   page-forms edge, the error codes and usage headers come from documentation and the fake only (facts file section 6).
   The platform's Meta app, business verification and App Review have not started (owner item 3).
2. **Facebook Login is not built.** An admin pastes the Page access token in the connect sheet. The real login (code
   exchange, listing the user's Pages) is the owner's live step.
3. **A removed Page loses its waiting leads.** Leads that arrived while a Page was paused (or its token was rejected) and
   are not in the CRM yet are ended as dead with `route_disconnected` after Remove (the token is deleted, so Meta cannot be
   read). They show in `GET /v1/integrations/lead-attention` and on the operations log, never silently, and the Remove
   dialog says so. Leads that need attention have an API and an alert but **no screen** yet.
4. **The Pages list shows live Pages only.** A remove that Meta did not confirm (`unsubscribe_unconfirmed`) is visible only
   in the session that ran the remove, and a request still running is lost on reload. A list that also returns those rows,
   and a list of pending requests, needs an API change (owner list).
5. Re-mapping a field to a `contact` target does not re-run identity resolution for leads already processed; earlier
   Inquiries are not back-filled when a question is mapped later.
6. The browser cannot learn the caller's permissions, so no settings page has a view-only state; a missing permission is
   said after the attempt (403).
7. Lows left open from M5-04 and M5-07 (`docs/build/TASKS-M5.md`): the idempotency key is unique per tenant (two members
   using one key get a 400); lead items of a removed route are retried until they end dead; a full form-bucket store (over
   50,000 forms active in a minute) skips a new form's form-level limit; hex-written IPv4-mapped addresses share one bucket;
   a Page with more than 50 active forms has only its first 50 read for new questions.
8. **Lost-lead windows.** The sweep looks back 48 hours: if it is down for longer (a rejected token, a reconnect days later)
   and the webhook was dropped too, those leads are never read back (an alert says the sweep is failing, but nothing lists
   the lost leads). Meta's own retention is the limit; see the facts file.
9. A new unmapped Meta question is said on the operations log only: there is no in-product notice to the tenant admin, and
   no alert counter is exported anywhere yet (true of every alert counter today). A submission id sent again with a
   different body is accepted and dropped (the audit lows of M5-06 and M5-08).
10. `inbox.received_at` is the database's `now()`, while the lead-attention list compares it with the platform clock (low
    L5 of the review). Fix by storing the platform clock's time, as the purge's answers now are.
11. Answer rows stored before the purge existed get no purge until that tenant's next submission arms it (no environment
    has such rows yet; `main` is not deployed).
12. The coverage proofs (`a1-m3`, `a1-m4`, `a1-m8`) no longer count every pending table as their own (the owner's old item
    3 is done in code: `a1-m3:107-117`, `a1-m4:129-139`, `a1-m8:579-580`); the full run below has no red proof.
13. Deployment: `CRM_HTTP_TRUST_PROXY_HOPS` must equal the real number of load balancers, or every per-source limit can be
   bypassed with a forged `X-Forwarded-For`.

## 4. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | **Commit migration 000040 now: `main` is not deployable without it.** `main` already carries a non-empty `migrations/current.sql` (166 lines, merged by PRs #97 and #98) and `SUPPORTED_SCHEMA` already reads `{ min: 40, latest: 40 }` (`src/platform/db/schema-version.ts`), while the newest committed migration is 000039; a build from `main` fails its readiness check until 000040 is applied. What 000040 holds: `inbound.meta_page_connection` and `inbound.meta_page_request` with their grants, the `crm_router` read policy on `inbound.hosted_form`, and `schema_version` 40. (The form maps, unmapped answers, website answers and form questions are already in committed `000039.sql`.) The agent's `db:commit` is refused by the permission system | Run `migration-reviewer`, then `npm run db:commit` yourself; do it before any release or deploy of `main` |
| 2 | Start the platform's Meta app, business verification and App Review (Advanced Access for `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement`) and the clinic's Meta access | Now; it takes weeks |
| 3 | The live demo on a Meta test Page and the live A10 proof | After item 2; then set `CRM_META_*` |
| 4 | Add "remove a Meta Page" to the list of actions that ask first (`docs/ui/DESIGN_SYSTEM.md` line 94 and the header of `records/confirm-dialog.tsx`); Pause and Resume send at once, as the list says | Add it: Remove cannot be undone and loses waiting leads |
| 5 | An API for the Pages screen: the list also returns `unsubscribe_unconfirmed` rows, and a list of pending requests | Yes, before many clinics connect Pages |
| 6 | A screen on the Lead forms page for leads that need attention (the API and the alert exist) | Yes, next UI task |
| 7 | Location of a lead whose clinic answer is unknown: the Inquiry goes to the Page's default Location (now built), else the Contact's Location, else the tenant's first Location, and the answer is listed | Confirm |
| 8 | A name alone does not identify a person (no Contact without a phone or e-mail) | Confirm |
| 9 | The hosted-form fill time is reported by the browser (stops naive bots only) | Ship with honeypot and enforced limits; a server-signed render token if spam is seen |
| 10 | A Page with more than 50 forms reads only its first 50 for new questions; each hourly sweep re-reads every form | Accept for launch; read only new or changed forms before many Pages are connected |
| 11 | Drop the scratch database `crm_audit_lateral_scratch` in the local Postgres (synthetic data; the guard hook refused the agent's drop) | `docker compose exec postgres dropdb -U postgres crm_audit_lateral_scratch` |
| 12 | Merge the pull request from `m5-gap6-answer-purge`; release `main` to `prod` only after items 1 and 3 and the independent review (`node tools/orchestrate/run.ts milestone M5`) | As written |

## 5. Final run

Two full `npm run ci` runs on this branch, both on the machine alone; no gate fails for a reason the work caused.

**Run 1 (on `428ba90`, before the review fixes):** PASS lint, types, boundaries, repo rules, knowledge index, dependency
audit, migrations + catalog, **isolation suite, proofs and tests (229 files, 3,828 tests, all passed: the three coverage
proofs that were red since M3 are green)**, web build, web bundle budget (all JavaScript 484.09 kB against 550; entry
chunk 138.37 kB against 170), telemetry privacy test, OpenAPI lint. FAIL: the browser gate, 6 of 1,972 tests; all six pass
alone (37 passed).

**Run 2 (on `2ec9cfb`, the final code and docs):** PASS the same eleven gates, plus the privacy scan (covered: app log,
metrics, traces, errors; **not covered: postgres, keycloak**). FAIL: the backend stage, 30 of 3,835 tests in 8 files, all the
known connection-limit flake ("remaining connection slots are reserved", 13 times in the log; the local PostgreSQL has
`max_connections` 100 and the suite peaks near it): the 8 files pass alone (295 of 295, `--maxWorkers=2`). FAIL: the browser
gate, 9 of 1,972; all nine pass alone (55 passed). Two of the nine are the new Meta keyboard tests (focus after Escape on
the Remove dialog and after the Reconnect sheet). **The Remove one turned out to be a real timing bug, not a flake**: with
the CPU throttled 20 times it failed 1 run in 6 (the dialog's focus fallback looked before the library had given focus back
and moved it to the section heading, so on a slow front-desk PC a cancelled Remove lost the keyboard's place). Fixed in
`09a9d9b` (the fallback now targets the Remove button while it is still usable); the throttled regression test went from
1 failure in 6 runs to 20 of 20 green.

**Run 3 (browser gate alone, on `bebe246`, the gate's own command):** 8 failed of 1,973, all 30-second load timeouts on
other screens plus the Meta phone-width and "Not checked yet" tests; the Remove focus test passed; all eight pass alone
(55 passed). The set of failing tests changes from run to run (calendar-people:759, held-and-erasure:148, nav:259 and
lead-book:805 appear in several runs and are not M5 code): load timeouts of a 15-minute run on this machine, not a defect.

Also run on the final code: the M5 proof set five times (18 files, 267 tests, green every time, `PROOFS.md`); the exit demo
three times (28 of 28); `test/m5-composition.test.ts` (7 of 7; red when the worker's `defaultLocation` line was removed).
oasdiff was not run locally (no API contract change in this branch: the Meta Pages paths were added by PR #97 and the
public form paths by PR #98).

**What this does not prove:** live Meta (owner items 2 and 3); migration 000040 applied on a real deployment (item 1);
the GitHub checks of the pull request.
