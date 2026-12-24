# Changelog

What has changed for partners, newest first. A change of wording is not listed.

## 2026-12-24

- New: `GET /v1/reports/campaigns` counts leads, qualified, booked, visited and customers of the leads created in a period, per option of one choice field the business maps URL values to (campaign, source, medium), with more rows: `not_mapped`, `no_value` and, for a caller who may not see Contacts on hold, `held`. `GET /v1/reports/campaigns/groups` lists the fields it accepts. Both need `reports.view`.
- `POST /v1/inquiry-stages` and `PATCH /v1/inquiry-stages/{id}` take an optional `counts_as_qualified`: the stage counts as qualified in the campaign report. No stage is marked until the business marks one. `GET /v1/reports/campaigns/qualified-stages` lists the marked stages. Changing a mark also changes past numbers of the campaign report.
- `GET /v1/bookings` with a `location_id` may send `new_bookings_held` (always `true` when it is there): new bookings from that Location's outside system may be missing here. Check that system before you offer a time.

## 2026-12-23

- `shared` on a phone or e-mail of a `Contact` counts only the other Contacts you may see. A Contact on hold, or at a Location outside your role, no longer makes it `true`.
- The `id` of a phone or e-mail of a `Contact` is now one id for each Contact: another Contact with the same number reads another id, and the id holds no time. Nothing takes this id as input.
- The list of roles (a staff route, not for client tokens) marks each role with `for_programs` and `client_allowed` (the schema `Role`), so a screen can offer a service client only the roles the API accepts.
- First published version of the guides and the reference.
