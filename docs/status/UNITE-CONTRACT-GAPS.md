# Unite contract: the vendor documents and the live sandbox against the M3 adapter (2026-11-14 / 15)

Sources: the Appointment Integration API v0.0.5 (17 May 2025), the legacy and current money-API documents and the
handover note (`docs/unite-conversations/`, git-ignored: the note holds real sandbox credentials), the vendor's API
Explorer reference, and **read-only calls to the sandbox** with the owner's credentials (kept only in
`.local/unite-sandbox.json`, git-ignored). The calls were GETs only: authorize, clinics, doctors, appointments for a
241-day window (live and cancelled), slots and patient search by PIN. No write was sent, no money endpoint was touched,
and no patient value was printed (field names, types and masked patterns only).

Before this review the adapter's wire names were guesses; many were wrong. All of the items marked FIXED are now built
and tested (`test/unite-wire-document.test.ts` uses the document's own sample bodies; the real client was also run
against the sandbox and read 143 appointments, 7 days of slots and patient records correctly).

## What the sandbox showed (facts, 2026-11-14)

| # | Fact | Effect |
|---|---|---|
| L1 | **The sandbox host is `https://ucexternalapiprod.uniteuae.care`** (the API Explorer's own base; the name says "prod" but the token's `environment` claim is **`TEST`**). The host named in the v0.0.5 document, `ucexternalapi-test.uniteemr.org`, answers authorize with "Token Invalid" unless the vendor's first token is sent, and we have none. | `UNITE_SANDBOX_URL` must be set to the Explorer host for the sandbox connection. FIXED: the client refuses a token whose `environment` claim does not match the connection (a sandbox connection accepts only `TEST`; a production connection refuses `TEST`; no claim is refused). So a host with "prod" in its name cannot be reached by mistake with a sandbox connection and read as sandbox. |
| L2 | **Authorize needs only the App ID and App Key** on that host (no first token). The answer is `Status: "Success"`, `Data {access_token, token_type, expires_in: 240, refresh_token, modules}`; the access token is a JWT (claims `jti, Id, mappingId, validTo, moduleName, environment, exp, iss, aud`) and **`exp` is 240 minutes away**. Failures come as **HTTP 200** with `Status: "Failed"` or `"Exception"`. | FIXED: `expires_in` is minutes and the token's own `exp` is used when shorter; `Failed` and `Exception` are both refused requests. The vendor's first token stays an optional part of the credential (`initial_token`, write-only) for the other host. |
| L3 | The appointment row has exactly the document's fields: `appointmentid` (number), `status`, `statusdescription`, `appointmentstarttime` and `appointmentendtime` as `dd-MM-yyyy HH:mm`, `remarks`, `clinicname`, `clinic_id`, `doctorname`, `doctor_id` (**can be null**), `patientfullname`, `patientmobilephone` (`971-123456789`, country code of 2 or 3 digits), `nationality`, `patientpin` (number), `createdby`, `createddatetime`, `modifiedby`, `modifieddatetime` (the text `NULL` when unset). **No visit type.** | FIXED: names, the null doctor (one "Doctor not assigned" resource), the mobile kept as E.164. The visit-type map has no source from the list: every synced booking uses the connection's fallback service (see O1). |
| L4 | **The default list leaves cancelled appointments out. `include_cancelled_appointment=true` returns ONLY the cancelled ones** (103 CVI rows against 40 live ones in the window; `=1` is a 400). | FIXED: one window read is two calls (live, then cancelled) merged by id; if either fails the window is unknown. This settles the contradicted vendor behaviour: a cancellation is a status change (`CVI`), and `missing` now means absent from both lists. Poll cost doubles. |
| L5 | The list takes **dates only** (`dd-MM-yyyy`). | FIXED: oversized windows split by whole days; a single day that is too large stays unknown. |
| L6 | Slots: `GET /gateway/available-slots` answers; `getavailableslots` is a 404. The answer is `Data {"YYYY-MM-DD": ["hh:mm AM", ...]}` for seven days, start times only (96 per day in the sandbox: every 15 minutes, all day). | FIXED: path, shape, 15-minute slots. |
| L7 | Patient search: `GET /gateway/PatientSearch?clinic_id=&pam_pin=` returns camelCase `patientPin, firstName, middleName, lastName, gender (M/F), mobileNo, emailId, dob (ISO), photoType, photoId, nationality, city, state`. A PIN it cannot resolve answers `Status: "Exception"`. `searchString` with a mobile or the PIN returned "No Data Found" (name search not tried). | FIXED for PIN search. O2 for the search string. |
| L8 | Doctors: no parameter; each doctor lists `clinics`. Clinics: `{clinic_id, name}`. | FIXED (filter by clinic on our side). |

## Fixed from the document alone (not yet exercised live)

| # | Document | Effect |
|---|---|---|
| W1 | Create has no PIN, no end time, no status; mandatory `firstname`, `lastname`, `gender` (M/F/U), `mobileno`, `clinicid`, `doctorid`, `startdatetime`; optional `duration`. Unite finds the patient by name and mobile or creates one. | The client sends exactly those fields; a patient with one name or an unreadable mobile is refused before sending. **A create can make a duplicate patient in the EMR** (O3). Reconcile after a lost answer now matches on clinic, doctor, start and (the person's PIN or the same mobile). |
| W2 | Update requires the patient part, clinic, doctor and start together. | The update sends the **EMR's own patient record read by PIN** (names, gender, mobile) back unchanged plus the new times, so the CRM never rewrites a patient's master data. If the EMR does not know the PIN, nothing is sent and a person decides. |
| W3 | Status update `{appointmentid, appointmentstatus}`, codes AAC ACF APH CNR CVI YTC NSW. | Unchanged; ids go as integers, and a digit string that is not a safe integer is never sent. |

No staff route sends writes yet (PADR-061), so W1 to W3 are exercised only by tests and by the workflow and assistant
paths of later milestones. **No write has been sent to the sandbox.**

## What M3-18 did with these facts (2026-11-15)

L4 (two lists) is now explicit in the interface (`getAllAppointments(..., { cancelled })`, `readBothLists`) and paced call by call; the simulator and the local fake model it (the "vanish" behaviour survives only as a fault). Already-cancelled appointments that the CRM never knew are not tracked. W1's create without a PIN is modelled in the simulator (duplicate patients are possible and tested). Writes stay unsent: a live-write switch (off by default) and a scan test. Synthetic fixtures shaped like the sandbox answers live in `test/support/sandbox-shapes.ts`. Decisions: PADR-079 Amendment 1, PADR-046 and PADR-047 amendments (PROPOSED).

## Still open (for Unite or the owner)

| # | Question | Default meanwhile |
|---|---|---|
| O1 | Where can a visit type (or the booked items) be read back? The list has none (the "with item details" variants take `itemcode` on a write only). | Fallback service for every sync appointment. Does the clinic group need visit types in the CRM at launch? |
| O2 | Patient search by name or mobile (`searchString`): what exactly does it match? | By PIN only. |
| O3 | Can a create identify the patient by PIN or photo id to avoid duplicate patients? What is the matching rule (name plus mobile)? | The CRM creates only for a Contact with two name parts and a readable mobile; reconcile matches by mobile too. |
| O4 | Is `modifieddatetime` updated on every edit (including status changes)? Can it replace part of the fingerprint? | Not used. |
| O5 | The complete status list and whether `CancelAppointments` (named in the e-mail thread, absent from the reference) exists. | The seven codes; an unknown code keeps the last status and opens an attention item. |
| O6 | Rate limits, retention, the production host and token for go-live; the vendor's first token for the `uniteemr.org` host. | The pacer's 500 ms gap and one concurrent call per connection. |
| O7 | Rotate the App Key and the portal password: the earlier consolidated note held them in plain text and may have been shared (the handover says so). | Owner action. |
| O8 | The money endpoints (consume-once: delivered records are archived after a fetch; mapping 1020): **never called**; a future consumer must write the full raw response to durable storage first (Q-055). | Not part of M3. |
| O9 | What does a window with NO appointments answer (live list and cancelled list)? Status Success with `Data: []`, `Data: null`, or something else (the patient search answered "No Data Found" as `Exception`)? | The client treats `Success` with no `Data` or an empty array as an empty list and any other answer without rows as a refused request; the poll then keeps the window unknown. A read-only probe of an empty window would settle it (needs the owner's say-so). |
| O10 | Does an appointment's end time or length change when the start time does not? | The fingerprint holds the start time, doctor, status and patient number only: a change of length alone is not noticed (a known gap; changing the fingerprint would mark every stored appointment changed once). |

## Side effect to know about

Logging in to the API Explorer with a browser script made the Explorer page itself call
`https://ucexternalapiprod.uniteuae.care/gateway/Authorize` once with the owner's App ID and App Key (that is what the
page does when you sign in). It read no data. The sandbox is on that host (token `environment` is `TEST`), but the
host name says "prod": this is why the token-environment guard exists.
