# Changelog

What has changed for partners, newest first. A change of wording is not listed.

## 2026-12-25

- New: `POST /v1/public/lead-sources/{id}` takes a lead from any website or tool, as JSON or form data of at most 64 KiB. The sender proves itself with the secret of the incoming webhook (`X-Webhook-Secret` or `Authorization: Bearer`) or with a signature. Send again after a 503, waiting as `Retry-After` says; the same delivery makes one lead.

## 2026-12-24

- New: `GET /v1/inquiries/{id}/visit` reads the website visit that came with an Inquiry: the first and the latest touch, each with its page, its referring site and the URL values the business keeps (the schema `InquiryVisit`). It never shows a click id or a visitor id.
- `POST /v1/form-submissions` takes an optional `visit` (the schemas `FormVisit` and `FormVisitTouch`, used by `FormSubmission`): the visit that led to the form, as the tracking script's `getVisit()` gives it. It is an extra: a broken or too large visit is left out and never makes a 400. The body may be 16 KiB larger for it; without it the limit stays 48 KiB. An answer named like a click id (for example a hidden `gclid` field) is taken as part of the visit; it stays an answer too only when the business has mapped that field.
- A run of an automation (the run list `/v1/workflows/{id}/runs` and one run) names its Setup in `setup_id`: an automation runs Setup by Setup, one run each. Null for a run made before Setups existed: it belongs to the first Setup.
- `GET /v1/bookings` with a `location_id` may send `new_bookings_held` (always `true` when it is there): new bookings from that Location's outside system may be missing here. Check that system before you offer a time.

## 2026-12-23

- `shared` on a phone or e-mail of a `Contact` counts only the other Contacts you may see. A Contact on hold, or at a Location outside your role, no longer makes it `true`.
- The `id` of a phone or e-mail of a `Contact` is now one id for each Contact: another Contact with the same number reads another id, and the id holds no time. Nothing takes this id as input.
- The list of roles (a staff route, not for client tokens) marks each role with `for_programs` and `client_allowed` (the schema `Role`), so a screen can offer a service client only the roles the API accepts.
- First published version of the guides and the reference.
