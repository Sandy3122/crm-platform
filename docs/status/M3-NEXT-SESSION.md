# M3 hand-off and the prompt for the next session (written 2026-11-15)

Read this first, then `docs/status/UNITE-CONTRACT-GAPS.md` (the contract register) and `docs/status/M3-CLOSE.md`.
No secret is in this file or may be put into it.

## 1. State of the repository

- Branch `m3-unite-adapter`, not pushed, no pull request (GitHub Actions is blocked by billing), no `prod` release.
  Last commits: M3-17 (client corrected against the vendor documents and the live sandbox), then the audit fixes of
  the write runner, the M3 close note and the UI review fixes. `git log --oneline | head -25` shows them; `git status`
  must be clean (the vendor documents are git-ignored on purpose).
- Backend suite: 150 files, 2,386 tests pass (`CRM_TEMPLATE_DB=crm_test_template_main npm test`). Web: 381 unit tests and the
  Playwright specs pass. **One red gate: the web bundle budget** (410.54 kB against 395 kB), the owner's decision;
  it was never raised.
- Credentials: `.local/unite-sandbox.json` (git-ignored; App ID and App Key only). The handover note with the real
  secrets is `docs/unite-conversations/04_*.md` (git-ignored). Never print, log, commit or paste either.

## 2. Is M3 complete?

**The M3 exit criteria as written are met against the simulator, but M3 is not "done" for the real Unite until the
follow-up work below (M3-18) is finished.** Reason: the vendor's documents and the sandbox showed that the contract is
not what the simulator and several design assumptions modelled. The HTTP client was corrected and tested (M3-17), but
the simulator, the poll's use of it, the first-load behaviour, three decision records and the credential form still
carry the old assumptions. Nothing contradicts the accepted decisions in a way that needs a reversal, but PADR-079
(still PROPOSED) needs an amendment and two behaviours need an owner decision (section 5).

## 3. Rules that hold in the next session

1. **Unite is called as little as possible.** The money endpoints are consume-once (delivered records are archived after
   a fetch): **never call them**, not even to look. For everything else use the simulator and the local fake
   (`test/support/fake-unite.ts`) with synthetic data. A new live call needs the owner's say-so in that session, is
   a GET, goes to the sandbox host only, and prints field names, types and masked patterns, never values. No write is
   ever sent to Unite without the owner's explicit yes (a create can make a duplicate patient in the EMR).
2. Sandbox host: `https://ucexternalapiprod.uniteuae.care` (the name says "prod"; the token's `environment` claim is `TEST`
   and the client refuses a token whose environment is not the connection's). The host in the v0.0.5 document,
   `ucexternalapi-test.uniteemr.org`, needs a vendor first token that nobody has.
3. Repository rules: commit author `Seeram Sandeep <seeram87@gmail.com>` through `git -c`; small commits (2 to 3 files);
   no AI or Co-Authored-By text; never touch `tools/checks/`, `.github/`, `infra/`, `.claude/`; decisions only as
   PROPOSED records (next number PADR-080, use the `decision-recorder` agent); synthetic data only; simple words for the
   owner; end every task with the two lines "Current session: ..." and "Next session: ...". A project hook blocks any
   Bash command line that contains the word for the consume-once money API: write such text with the Edit or Write tools.
4. Use the subagents the project defines: `isolation-auditor` after changes to work kinds or data access,
   `ui-reviewer` after any change under `apps/web`, `independent-reviewer` before calling the task done.

## 4. What the contract says (short; the register has the detail)

- The list of appointments leaves cancelled ones out; `include_cancelled_appointment=true` returns only cancelled ones.
  The client now reads both and merges them, so a window costs two calls.
- The list has no visit type; `doctor_id` can be null (one "Doctor not assigned" resource); the list takes dates only.
- A create has no PIN and may create a duplicate patient; an update needs the patient part (the client sends the EMR's own
  patient record read by PIN). Writes have never been sent to the sandbox.
- Failures come as HTTP 200 with `Status` `Failed` or `Exception`. `expires_in` is minutes (240).

## 5. Work for the next session (task M3-18, in this order)

Add the task to `docs/build/TASKS-M3.md` first, claim it, then work in small steps with tests.

1. **Simulator and fake follow the real contract (no live call needed).**
   - The simulator's `getAllAppointments` should model the two lists (live and cancelled) and the default behaviour
     becomes "cancelled only from the cancelled list"; keep the old "vanish" mode only as a fault. Add doctor-less
     appointments, the `Exception` status, mobile numbers in the vendor's `971-123456789` form, and patients found by PIN.
   - A create in the simulator takes no PIN: it matches a patient by name and mobile and otherwise makes a new patient
     (so tests can show the duplicate-patient risk and the reconcile by mobile).
   - Add **synthetic fixtures** shaped exactly like the sandbox answers (field names and types from the register; invented
     values) under `test/support/`, and make the contract tests use them. This is the "use mock data" rule in practice.
2. **Poll design with two reads.** Today the HTTP client makes the second (cancelled) call inside one `getAllAppointments`
   with its own small gap. Decide and implement the cleaner shape: either the `UniteApi` gets an explicit
   `includeCancelled` argument so the poll's pacer paces each call, or the client keeps both. Re-check that a window whose
   cancelled read fails is "unknown" (never a partial diff), that the mass-absence guard thresholds still make sense now that
   cancellations are not absences, and that the poll cost doubling fits the pacer (500 ms gap, one concurrent call).
3. **First load and cancelled appointments (owner decision first).** In the sandbox window, 103 of 143 appointments were
   cancelled. Today the first load creates a Contact and a cancelled booking for each of them. Ask the owner, recommend:
   on a first load, skip appointments that are already cancelled (no Contact, no booking, no link), and track a
   cancellation only for appointments the CRM already knows. Whatever is decided, add tests that count Contacts and
   bookings after a first load with many cancelled appointments.
4. **Decision records.** Use `decision-recorder` to draft a PROPOSED amendment to PADR-079 (and a note to PADR-046) covering:
   the two-list read, the token-environment guard, the optional `initial_token`, no visit type from the list, the doctor-less
   appointment, the update that sends the EMR's own patient record. Do not mark anything accepted.
5. **Credential form.** The settings page has no `initial_token` field (the API accepts it, write-only). Add it as an optional
   field with the same write-only rules, strings through i18n, states, tests, screenshots and a `ui-reviewer` pass. Show the
   connection's environment and host clearly so nobody mistakes the "prod"-named sandbox host for production.
6. **Visit types (owner decision).** The list has no visit type, so the visit-type map and settings tab have no input.
   Ask the owner whether visit types are needed at launch; the options are the booked items (write side only), the
   remarks text, or leaving it out. Until answered, every synced booking uses the connection's fallback service.
7. **Writes: keep them unsent.** Re-read `docs/status/UNITE-CONTRACT-GAPS.md` W1 to W3 and the open questions O3 and O4
   (duplicate patients on create, whether `modifieddatetime` can replace part of the fingerprint). Make sure no staff route
   or workflow can reach `unite.write` for a real connection until the owner has agreed a live write test with Unite.
8. **Small items.** A unit test for the "Doctor not assigned" resource name; the RefreshToken call has only run in tests
   (one live refresh is allowed only with the owner's say-so); update `docs/status/M3-CLOSE.md`, `STAGE17.md` and
   `PROOFS.md` (A9 stays PARTIAL until the live proofs of Q-046 B are run by the owner with Unite).

Then run the gates (`npm run ci` on a quiet machine; known red: the bundle budget), run the reviews, update the close
note, and end with the two session lines. Merging to `main` and the `prod` release markers stay the owner's decision
(`docs/status/M3-CLOSE.md` section 5).

## 6. Questions for the owner (put them in the first message of the session, recommendation first)

1. First load: skip already-cancelled appointments? (Recommend yes.)
2. Visit types at launch: needed or not? (Recommend: not at launch; fallback service.)
3. May the poll's cost double (two reads per window)? (Recommend yes; it is the only way to see cancellations.)
4. Bundle budget: raise to 420 kB or ask for the Unite chunk to be cut? (Recommend raise.)
5. When Unite is asked next, ask for: the first token for the `uniteemr.org` host or confirmation that the Explorer host is
   the sandbox, the name-search contract, how a create can name the patient by PIN, the `modifieddatetime` meaning, and the
   complete status list.

## 7. The prompt to paste into the next session

```
We are continuing M3 (Unite adapter) in /Users/seeramsandeep/Magnum/CRM/crm-platform on branch m3-unite-adapter.
First read, in this order: docs/status/M3-NEXT-SESSION.md (hand-off and rules), docs/status/UNITE-CONTRACT-GAPS.md
(what the vendor documents and the live sandbox showed), docs/status/M3-CLOSE.md. Then run git status and git log to
confirm the state; do not trust the status files alone. The vendor documents are in docs/unite-conversations/
(git-ignored; the handover note there holds real secrets: never print or commit it).

Goal: finish task M3-18 as listed in section 5 of the hand-off: make the simulator, the local fake and the poll follow the
real Unite contract (two appointment lists, cancelled appointments only from the cancelled list, doctor-less
appointments, Exception status, vendor mobile format, a create that matches a patient by name and mobile), decide the
first-load rule for already-cancelled appointments, draft the PROPOSED PADR-079 amendment, add the initial_token field to
the credential form, and close the remaining small items.

Hard rules: do not call Unite (live) unless I say so in this session; never call the money endpoints; never send a
write to Unite; use synthetic fixtures shaped like the sandbox answers; do not print credentials or patient values.
Ask me the owner questions in section 6 first, with your recommendation, then work autonomously with the recommended
answers. Use plan mode for anything larger than a small fix, tests with the code, the project subagents for reviews,
small commits as Seeram Sandeep with no AI attribution, and finish with "Current session: ..." and "Next session: ...".
Explain everything to me in simple words.
```
