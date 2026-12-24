# Tasks — pre-M9 hotfix: erased patients must stay erased through Unite sync

Status: PLANNED 2026-12-11 (draft for the owner's approval; no code yet). **Not part of M9's build order** — this is
the CRITICAL item from `docs/status/STAGE17.md` item 44(a), named independently of any milestone so it can be picked
up immediately. The owner already decided (`docs/status/M3-CLOSE.md` lines 51, 67, item 2) this must be fixed before
the first real tenant.

## The bug

`src/modules/integration/unite-sync.ts`, method `#contactFor` (around line 360-399), is the only place a new Contact
gets created from a Unite appointment. It matches the appointment's PIN against an External Reference
(`findContactByExternalRef`); if nothing matches, it creates a brand-new Contact from `PatientName` and
`PatientMobile` with **no check against the erasure ledger**. If a patient was erased (PADR-029/042) and their PIN
reference was deleted with them (`deleteExternalRefs`, called in `eraseContact`), the next Unite poll that sees their
PIN again has no match — and silently recreates them from their old name and phone, with no warning to anyone.

This can only happen on the "no PIN match" path inside `#add()` (new appointments only); `#change()` works from an
already-linked `StoredLink` and never creates a Contact, so it is not at risk.

## Why this breaks a real rule

`isErasedValue` (`src/platform/retention/index.ts:316`) exists for exactly this: "Was this normalized phone or e-mail
fingerprinted by an erasure in the caller's tenant? (Imports ask this.)" `src/app/lead-intake.ts:134-139` already
calls it before creating a Contact from an inbound lead, and returns an `'erased'` outcome instead of creating one.
Unite sync is an importer too (PADR-046) and currently does not ask. This is the "one path per concern" rule
(AGENTS.md) being bypassed, not a new kind of check to invent.

## The fix (recommended)

1. **`UniteSyncDeps`** (unite-sync.ts:78) gains an optional `keys?: FingerprintKeys` field, same type lead-intake
   already takes. `main.ts` wires the same `FingerprintKeys` instance used elsewhere (one key, one derivation,
   PADR-041).
2. In `#add()`, before calling `#contactFor` on the no-PIN-match path: normalize `a.PatientMobile` with
   `normalizePhone` (`src/platform/locale/phone.ts`, the Location's default country — same normalization
   `lead-intake` and `#contactFor`'s own `addContactPoint` call already rely on), then call
   `isErasedValue(tx, keys, 'phone', normalized.e164)`. If the mobile does not parse, or is empty, skip the check
   (nothing to check; matches today's behavior of keeping an unparseable mobile off the Contact entirely).
3. **If erased:** do not create a Contact. Call `this.#attention('erased_patient', a)` (a new `AttentionItem` kind,
   added to the union at unite-sync.ts:61-69) instead — same shape as the existing `no_pin` attention item, so it
   surfaces through the already-built M3-08 attention queue, not a new notification path. The appointment is skipped
   this poll and every poll after, the same way a `no_pin` appointment already is (no booking, no Contact, no link);
   a human has to act (the M3-08 queue), not the sync job, to decide what the clinic actually does about a returning
   erased patient.
4. If `deps.keys` is undefined (not configured for this tenant/environment), skip the check and keep today's
   behavior — do not fail closed here, because unlike `recordErasure` (which refuses to erase without a key), a
   missing key here would make `#add` throw on every unmatched appointment, which is worse than the bug it fixes.
   Recommend the owner confirm this trade-off (see below).

## Acceptance criteria

- An erased patient's phone, re-appearing on a Unite appointment with no PIN match, produces an `erased_patient`
  attention item and **no new Contact, no booking, no link row** — not even a disabled or flagged one.
- A non-erased patient's unmatched appointment still creates a Contact exactly as today (no regression).
- An appointment whose mobile does not parse as a phone number is unaffected (same as today: no erasure check
  possible, Contact still created without a phone point).
- `firstLoad` and later-poll syncs behave the same way (the erasure check does not depend on `origin`).

## Tests (AGENTS.md "always test": this touches patient data, data loss, and an external system — mandatory, not optional)

- One test: an erased Contact's fingerprinted phone reappears in a Unite appointment with no PIN match → attention
  item recorded, no Contact/booking/link created. (The "it refuses" half of "one test that it works, one that it
  refuses".)
- One test: an unmatched appointment with a phone that was never erased still creates a Contact as today (the
  "it works" half — a regression guard on existing behavior).
- Reuse `test/unite-sync.test.ts`'s existing fixtures and `FingerprintKeys` test helper (check `test/retention.test.ts`
  or `lead-intake` tests for the pattern) rather than inventing a new one.
- No isolation test needed beyond what the suite already does for Contact creation (the fingerprint lookup is scoped
  by `tx.tenantId` already, inside `isErasedValue`) — this is a behavior change inside an existing tenant-scoped path,
  not a new table or route.

## Owner decisions (recommendation first, taken as recommended unless the owner says otherwise)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Missing `FingerprintKeys` (not configured for a tenant/environment) | Skip the check, keep today's behavior (recreate). Fail-open here, not fail-closed — the alternative is the sync job throwing on every unmatched appointment for that tenant, which is a worse outage than the bug being fixed. Flag it as a go-live gate instead (same list as items 44(b)/(c)): no tenant should go live without `FingerprintKeys` configured. **Replaced on 2026-12-24 by the owner's yes to item 19 of `docs/build/TASKS-M12.md` (M12-02f):** without the key, a business that erased somebody holds new patients from Unite until the key is set; known visits go on, and the sync does not stop. |
| 2 | What the clinic does once `erased_patient` is in the attention queue | Out of scope for this task — M3-08's existing attention-queue UI/workflow handles it; no new UI here. If the owner wants a different resolution (e.g. auto-notify a specific role), say so and it becomes its own task. |
| 3 | Branching | One small branch off `main` (not part of `m9-*`), merged by its own PR the moment it is done and green — this is independent of M9's build order per STAGE17 item 44. |

## Scope note

Corrected during the build (2026-12-11). The first draft said "no migration, no API change". That was wrong. Every
attention item is stored as a row in `platform.sync_attention_item`, and the `kind` column has a fixed CHECK list from
committed migration 000035. The attention-kind type in `src/platform/db/schema.ts` mirrors that list. So
`erased_patient` could not be stored: the first try failed typecheck and hit `sync_attention_item_kind_check` at run
time. Raising the item only through `onAttention` would have dropped it silently, because production never sets that
callback. The fix therefore needs:

- **Migration (expand only):** `migrations/current.sql` drops `sync_attention_item_kind_check` and adds it back with
  `erased_patient`. No new table, no new policy. It needs `migration-reviewer`, then the **owner's** `npm run db:commit`
  before the merge.
- **API contract:** `erased_patient` is added to `UniteAttentionKind` in `api/openapi.yaml`, with the two generated
  type files regenerated, and to `ATTENTION_KINDS` in `src/modules/integration/routes.ts`. The local oasdiff run
  reports 2 ERR `response-property-enum-value-added` (`GET /v1/integrations/unite/attention` and
  `POST /v1/integrations/unite/attention/{id}/resolve`). The fix is the same as M2-08's widened enum: two lines in
  `api/oasdiff-ignore.txt`, which need the **owner's approval** (it is a release-gate file).
- **Staff UI:** the kind gets its title and sentence in `apps/web/src/screens/settings/attention-words.ts`, and is placed
  in the "Other" tab in `attention-rules.ts`. Only "Mark as seen" (`dismissed`) fits it.
- **Wiring:** `src/app/worker.ts` passes the fingerprint keys to `registerUniteKinds`. Only the worker runs polls: "Sync
  now" only reschedules the poll item. The API's `compose.ts` registers the kinds only to enqueue them, so it needs no
  keys.

`isolation-auditor` should still review it once, since it touches `src/modules/integration` tenant data access, per
AGENTS.md's "after any change to... work kinds, routes or tenant data access."

## Status: DONE (2026-12-11)

Built as specced. `isErasedValue` is checked (phone fingerprint, tenant-scoped twice over: a per-tenant HKDF key and
RLS on `platform.erasure_fingerprint`) before `#contactFor` creates a Contact on the no-PIN-match path; when it
matches, an `erased_patient` attention item opens instead and nothing is created. Migration committed as 000051
(schema 51); `api/oasdiff-ignore.txt` widened by 2 lines (owner-approved, same pattern as M2-08). isolation-auditor
found no isolation defect; the one Medium it asked for before merge — no test proved the worker actually wires a
configured `FingerprintKeys` into the Unite poll (a future refactor could silently drop it with every existing test
staying green) — is now closed by `test/unite-erasure-composition.test.ts`, which runs the real worker composition
end to end against a fake Unite server.

**Not closed, recorded as follow-up (isolation-auditor's Medium M2 — do not mark STAGE17 44(a) fully closed):** the
check is phone-fingerprint only. A returning erased patient still gets recreated when (a) the phone was shared with
another Contact at erasure time (fingerprints only "own" points), (b) the Unite record's mobile is empty or
unparseable, or (c) the patient's mobile changed in Unite. Unite's real identity key is the PIN, and erasure deletes
the PIN reference without fingerprinting it. Recommended next step: fingerprint the Unite PIN reference (connection +
clinic + PIN) in the erasure ledger and check it too on the no-match path — its own task, not part of this hotfix.

Also recorded, Low, not blocking: a dismissed `erased_patient` item reopens on every poll while the appointment
stays unmatched (same existing behavior as `no_pin`/`bad_time` — not new, not regressed).
