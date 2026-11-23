# M4 Inbound pipeline and WhatsApp (Gallabox first) — close note (2026-11-22, branch `m4-settings-close`)

Written by Claude Code at the end of M4. M4-01 to M4-09 were merged earlier (PRs #88, #89); M4-10, M4-11 and M4-12 are on `m4-settings-close`, with the fixes of three independent reviews. Nothing here is released to `prod`.

## 1. What was built in this last stretch

- **M4-10 backend.** Admin routes under `/v1/integrations/whatsapp` (connect, list, read, pause, resume, rotate the webhook, remove, request status, checklist, Location-to-number map, templates and the staff action that sets a waiting template's platform category, tenant default and per-Location contact-time windows) and `/v1/contacts/{id}/contact-time`. Connect, pause, resume, rotate and remove are asynchronous: the route stores the key pair in the secret store, writes a request row and queues work; the worker does the privileged part (`crm_connector`) and the screen polls the request. New tables in section 12 of the one pending migration 000039: `connection_request`, `connection_checklist`, `contact_time_window`, `contact_time_preference`. Contact-time preference (PADR-035) is applied to deferrable sends only, in the Location's time zone, most restrictive window for a shared contact point.
- **M4-10 screens.** Settings > Integrations > WhatsApp (lazy), the Integrations card with the real state, the Contact's own preference. Independent UI review: all findings fixed; light, dark, right-to-left, phone width, keyboard, network and privacy specs.
- **Found by the reviews and fixed (these were real gaps):** the Gallabox webhook route was only mounted with a Meta app secret that no entry point passes, so no inbound message could ever arrive in production (now `CRM_WEBHOOK_PARK_KEY`); inbound messages always opened in the tenant's first Location, so a reply from a second number was refused (now the connection's mapped Location); status webhooks were all parked (now applied to our own attempts, recipient checked by keyed hash); the Gallabox consent flag was never mirrored (now a work kind); the silence alert chain was never re-armed; a connect could register a webhook at a 404 address; a dropped connect left a pending request and a key pair for ever (sweep added).
- **M4-11.** `test/proofs/a1-m4-coverage.test.ts` (8 M4 tables, 20 tests); A3, A5, A10 and A11 re-run five times each, evidence in `docs/status/PROOFS.md` ("M4-11 re-runs").
- **M4-12.** `test/m4-simulated-day.test.ts` (12 tests: connect, inbound, reply and delivery state, re-categorization with one task per booking, STOP, forged webhook, second tenant, contact-time deferral) and `test/m4-composition.test.ts` (the real `composeApi` and worker composition).

## 2. Gates (full local `npm run ci`, 2026-11-22)

See section 6 for the final run. Known reds, none caused by M4-10 to M4-12:
- `a1-m3-coverage` and `a1-m8-coverage`: their guards scan the pending migration and turn green when the owner commits 000039.
- Web bundle: about 464 kB of JavaScript against the 420 kB limit (entry chunk is within its limit). The M4-10 screens add about 17 kB, all lazy. I did not change the limit; it is the owner's decision.
- `npm audit` (picomatch, dev tooling) as in M8.
- Browser specs: a different one times out under machine load in a full run and passes alone (six re-run alone, 111 of 111 passed).

## 3. Reviews

Migration review twice (verdict COMMIT; two small items fixed or noted), isolation audit twice (no cross-tenant leak; the mediums were test gaps, fixed), ui-reviewer (15 findings and polish, fixed), independent milestone review (four high findings; H1 Location, H4 webhook gating fixed, H3 and H2 below are the owner's), proof-runner.

## 4. Gaps, critical first

1. **Booking reminders and marketing messages have no producer in the product.** The only production caller of the send path is the staff reply. `send_message` in the automation registry is declared and implemented nowhere. So "a re-categorization creates tasks" and "opt-out stops queued marketing" are proven on the send path (with sends queued by the tests), not through a product flow. This is M6 scope in the owner's plan unless the owner says otherwise.
2. **No production secret store.** Only the development file store exists; in production connect, rotate and remove answer 503 and every send fails with `no_channel`. The AWS Secrets Manager store is a go-live item.
3. Delivery status: `sent`, `delivered` and `read` arrive by webhook for our own attempts; a missed one is repaired by a 30-minute read-back, 20 a run. A `failed` status applied by webhook queues a read but the read does not re-check that attempt itself.
4. Gallabox lists no messages, so a patient message sent while the webhook was down cannot be repaired. Not built (the API does not allow it).
5. The suspended-tenant holding reply is not built. The Booking `needs_attention` for "no valid connection" is only an alert.
6. The "inbound within one minute" criterion is proven with the platform clock and the worker's poll interval (read from the code), not on a live worker.
7. Threads open in the Location of the number the patient wrote to; Location B staff can read the text of a Location A contact who wrote to B's number (name still hidden without `contacts.view` for A). Confirm this is what you want.
8. Contact-time windows are checked for overlap by the app only; two concurrent edits could overlap them.
9. Modern-web-guidance skill was not run for the new screens (the builder had no Skill tool); the page uses native `input`/`fieldset`/`bdi` and adds no dependency.
10. Arabic and Hindi catalogues are empty app-wide; Arabic is the right-to-left layout check only.
11. Not covered by any test: the real Gallabox wire (only the local fake), the "still working" state after 40 polls.

## 5. Owner-decision list (recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| 1 | Migration 000039 (sections 1 to 12; `migration-reviewer` verdict COMMIT) | Run `npm run db:commit`; the two A1 coverage reds go green. Sign off item 2 at the same time |
| 2 | A10 proof now asserts a narrower rule: staff may set `platform_category` only on a template waiting for it, guarded by a trigger (a relabel of a categorized template is refused) | Accept |
| 3 | Q-042: one WhatsApp number for the three clinics or one each, and who holds it now | Needed before go-live; the Location map supports both |
| 4 | Are booking reminders and marketing sends M4 or M6? | M6 (needs the automation `send_message` action); accept that M4's exit is proven on the send path |
| 5 | Web bundle (about 464 kB against 420 kB) | Raise the "all JavaScript" limit to 470 kB (all new code is lazy; the entry chunk is unchanged) or cut code |
| 6 | The consent refusal answers 400 with `errors[].code` instead of 422 `consent_missing`, and `referral_headline` is returned to `conversations.manage` (reverses M1-13) | Accept both; record in PADR-081 |
| 7 | PADR-078 (quick booking from a Conversation) | Accept |
| 8 | Production secret store (AWS) and `CRM_PUBLIC_BASE_URL` plus `CRM_WEBHOOK_PARK_KEY` in the API and the worker | Go-live item; both variables are needed together |
| 9 | Send the remaining Gallabox questions (channel ownership with zero templates, template list paging, status webhook authentication) and run the demo on a Gallabox test channel | Do both before go-live |
| 10 | Location visibility of threads (gap 7) | Accept |
| 11 | Merge `m4-settings-close`, then release M4 to `prod` (fast-forward, tag `release/M4`) | After items 1 to 5 |

## 6. Final run

Filled in below after the last full run.
