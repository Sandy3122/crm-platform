# Changelog

What has changed for partners, newest first. A change of wording is not listed.

## 2026-12-24

- New: `GET /v1/inquiries/{id}/visit` reads the website visit that came with an Inquiry: the first and the latest touch, each with its page, its referring site and the URL values the business keeps (the schema `InquiryVisit`). It never shows a click id or a visitor id.
- `GET /v1/bookings` with a `location_id` may send `new_bookings_held` (always `true` when it is there): new bookings from that Location's outside system may be missing here. Check that system before you offer a time.

## 2026-12-23

- `shared` on a phone or e-mail of a `Contact` counts only the other Contacts you may see. A Contact on hold, or at a Location outside your role, no longer makes it `true`.
- The `id` of a phone or e-mail of a `Contact` is now one id for each Contact: another Contact with the same number reads another id, and the id holds no time. Nothing takes this id as input.
- The list of roles (a staff route, not for client tokens) marks each role with `for_programs` and `client_allowed` (the schema `Role`), so a screen can offer a service client only the roles the API accepts.
- First published version of the guides and the reference.
