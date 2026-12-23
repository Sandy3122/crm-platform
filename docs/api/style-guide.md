# Style guide

These rules hold for every route, so you can write them once in your program. The sample client in
[Getting started](getting-started.md) follows them.

## Requests

- Send the access token in the header `Authorization: Bearer ...`. Never put it into the address: that is refused with 400
  `credentials_in_query`.
- The token decides which clinic you work with. There is no clinic id to send.
- Bodies are JSON in UTF-8, with `Content-Type: application/json`. Only the token call is a form.
- Never put personal data into an address. Search takes its text in the body: `POST /v1/search`.
- Every answer has the header `X-Correlation-Id`. Write it into your log, and give it to us when you ask for help.

## Reading lists

Lists come in pages. `limit` is 50 when you leave it out, and at most 200. Send `next_cursor` of one page as `cursor` of the next
one, until `next_cursor` is null. A cursor is a text without a meaning: do not take it apart.

- A page can hold fewer records than `limit`, or none, although more follow. Only `next_cursor` says where the end is.
- There is no total number.
- `GET /v1/contacts` lists active Contacts only, and `GET /v1/companies` leaves archived ones out unless you send
  `include_archived=true`.

## What you may see

- A record of another clinic, one your client may not see, one that never existed and an id with a wrong form all answer the same
  404 `not_found`.
- A field your client may not read is left out. It is not null: null means that the field is empty.
- Filtering by a field you may not read is refused with 403 `filter_not_permitted`.

## Changing records

**Send an `Idempotency-Key` with every request that changes something.** It is a text of your choice, 1 to 255 visible ASCII
characters without spaces, for example a new UUID. When you do not know whether a request arrived, send it again with the same key:
it is done once, and you get the first answer again.

| Answer | Meaning |
|---|---|
| 400 `idempotency_key_required` | the header is missing |
| 409 `request_in_progress` | the first attempt is still running: wait as long as `Retry-After` says, then ask again |
| 422 `idempotency_key_reused` | the key was used for another request: make a new key |

A key is kept for 24 hours. A request that failed does not use up its key.

**Send `If-Match` when you change a record that has a version.** Read the record, take the `ETag` header (for example `"3"`), and
send it as `If-Match`. If somebody changed the record in between you get 412 `precondition_failed`: read it again, decide again, send
again. Without the header you get 428 `precondition_required`. The reference shows which routes ask for it. `PATCH` changes only
the fields you send, and null empties a field.

A change of a Contact answers with its id and new version only. Read the record when you need the rest.

## Errors

An error is JSON of the type `application/problem+json` with `status`, `title` and `code`. **Decide on `code`, never on the
text**: texts change, codes do not. New codes can be added, so treat a code you do not know like the general meaning of its status.
Wrong input is 400, and `errors` lists each `field` with a `code` of its own.

| Status | What to do |
|---|---|
| 400, 404, 422 | the request is wrong or the record is not there: do not repeat it unchanged |
| 401 | get one new token and try once more |
| 403 | your client may not do this: ask the clinic. `ip_not_allowed`: the clinic accepts only known network addresses. `tenant_suspended`: the clinic is suspended |
| 409 | the record is in another state than you thought: read it, then decide |
| 412 | somebody was faster: read, decide, send again |
| 429 | too fast: wait as long as `Retry-After` says |
| 503 `tenant_maintenance` | the clinic is in maintenance: reading works, changes do not. Wait as long as `Retry-After` says |
| other 5xx, no answer | wait and repeat, longer each time, with the same `Idempotency-Key` |

## Merged and erased Contacts

- A Contact that was merged into another one answers a read with 301. The `Location` header and `merged_into` name the one that
  lives on. Many HTTP libraries follow a 301 without telling you: switch that off, so that you notice it and correct the id in
  your data. A change answers 409 `record_merged`.
- An erased Contact answers 410 `record_erased` for 35 days, and 404 afterwards. Delete your copy.

## Dates, money, unknown values

- A moment is a text with a time zone, for example `2026-12-23T08:00:00Z`. A day is `2026-12-23`.
- Money is a whole number of the smallest unit together with a currency: `amount_minor` 45000 and `currency` `AED` is 450 dirhams.
- Ignore fields you do not know, and accept values you do not know. Both can appear at any time, see
  [Versions and deprecation](versions.md).
