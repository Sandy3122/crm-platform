# Changelog

What has changed for partners, newest first. A change of wording is not listed.

## 2026-12-31

- WhatsApp connections have a Gallabox region. `POST /v1/integrations/whatsapp/connections` takes an optional `region` (`default` or `ae`; the schema `WhatsAppConnectRequest`). `WhatsAppConnection` and `WhatsAppConnectionDetail` carry `region`. New: `PATCH /v1/integrations/whatsapp/connections/{id}` (the schema `WhatsAppConnectionPatch`) changes it and answers 200 with the connection; it needs `integrations.manage`. `ae` is for accounts on Gallabox's UAE servers.
- New: the lead log. `GET /v1/lead-log` lists every attempt to bring in a lead (website forms, server forms, incoming webhooks, Meta lead ads, and WhatsApp chats that made or joined a lead) and hourly counts of attempts refused or dropped before they were stored, newest first, for at most 90 days at a time (the schemas `LeadLogPage` and `LeadLogRow`). `GET /v1/lead-log/{id}` reads one entry with its timeline, the fields that arrived and where the lead came from (`LeadLogDetail`). Both need `integrations.view`. `POST /v1/lead-log/{id}/send-again` and `POST /v1/lead-log/{id}/dismiss` (`LeadLogSendAgain`, `LeadLogDismiss`) need `integrations.manage`. Ids, codes, counts and times only in the list; a field's value only in the detail, never for a restricted field.

## 2026-12-30

- `Inquiry` and `Conversation` may carry `website_match` (the schema `WebsiteMatch`): the website's own visitor id the lead or chat came with, and the WhatsApp reference code its message used, so staff can find the person in another tracker. Left out for a caller who may not see the ad data; null when there is none.
- `Inquiry` may carry `returning` (the schema `LeadReturning`): `new`, `known_number` (the phone already belonged to a Contact of this business) or `same_visitor` (a new phone, but the same website visitor as an earlier lead, named in `same_visitor_lead_id`; a hint, never a merge). Decided when the lead is made; null for older leads.
- `LeadReturning`: `same_visitor_lead_id` is null when the caller may not see that lead or it was erased.
- `Conversation` may carry `returning` (the schema `LeadReturning`): the label of the chat's lead, null when it has none or the caller may not see that lead.
- `website_match` and `returning` on `Inquiry` and `Conversation` come only with the read of one record by a staff session (a chat's only to who may read its message bodies); lists, stored replays and API clients never get them.
- `TrackingWebsite` carries `last_whatsapp_refused_at`: the last click whose id did not match the website's pattern (never the id).
- `TrackingPatternChecked` may carry `warnings` (`TrackingPatternWarning`: `short_ids`, `digits_only`) for a valid but weak pattern.
- `TrackingWebsite` carries `pattern_warnings` for its saved pattern, and `TrackingWritten` carries them after a website's write.
- `GET /v1/integrations/whatsapp/chat-leads` sends the `Allow` header: `GET, PUT` when the caller may switch it (`integrations.manage`), else `GET`.

## 2026-12-26

- The schema `Problem` has one more code, `operator_read_only` (403): a read-only view of the business opened by the platform's own support team tried to change, export or download something. A partner's token never gets it.
- `Problem`: the code list adds `payment_refused` (409), for a payment a business starts from inside the app that cannot start; `errors[0].code` says why. A partner integration does not meet it. As before, treat a code you do not know as its status.
- `PUT /v1/reports/campaigns/costs` takes a `version` per row (the schema `CampaignCostSet`): to change a typed amount, send the version you read; another one is 412, none is 428, so nobody overwrites another person's amount unseen. Leave it out for a new row.
- New: what each campaign cost per month, as the business types it. `GET /v1/reports/campaigns/costs` lists the amounts of one field of `GET /v1/reports/campaigns/groups` for whole months (the schemas `CampaignCostList` and `CampaignCost`); it needs `reports.view` at every Location. `PUT /v1/reports/campaigns/costs` sets the amounts of one month (the schemas `CampaignCostSet` and `CampaignCostWritten`) and `DELETE /v1/reports/campaigns/costs/{id}` removes one with `If-Match`; both need `tracking.manage`. Amounts are whole numbers in the currency's minor unit, one ISO 4217 currency per row, never converted or added across currencies. Nothing is read from Google or Meta. `GET /v1/reports/campaigns` is unchanged.
- An automation that starts from a lead may now have a `send_message` step. Publishing it can answer the new step codes `answer_not_allowed`, `answer_too_late` and `field_not_for_lead`, and the warning `first_name_may_be_unknown`.
- New: `GET /v1/tasks/{id}/automation` says which automation an administrator task is about (the schema `TaskAutomation`: its id, name and state). It needs `tasks.view` for the task and `workflows.view`; a task without an automation answers 404. The `Task` itself is unchanged.
- The field map of an incoming webhook, which a business sets in the app, takes the `visit` part `submitted_at`: the path that says when the person sent the request. It dates the lead's first touch, never later than the delivery's arrival; without it, or when the value is missing or cannot be read as a time, the arrival dates the lead as before, and a mapped value that is missing or unreadable leaves the lead without a request channel. Readable: an ISO 8601 date and time with its zone (`Z` or an offset), a date alone (midnight UTC), or Unix time in seconds (10 digits) or milliseconds (13 digits); a date and time without a zone is not read. A source without it shows the warning `submitted_at_not_mapped`: leads a tool sends late or in bulk then count as new requests.
- `GET /v1/inquiries/{id}/visit` sends the header `Click-Ids-Kept` when the Inquiry has click ids: their names (for example `gclid`, `msclkid`), each with the day (UTC) it will be deleted, as `gclid;until="2027-03-14"`. Never the id itself. Without click ids the header is not there.

## 2026-12-25

- New: `GET /v1/contacts/{id}/ad-sharing` says whether a Contact's results may be shared with ad platforms (Meta, Google): `state` `no`, `yes` or `none` (no record: may be shared), why, and the person's records, newest first (the schema `ContactAdSharing`). `POST /v1/contacts/{id}/ad-sharing` records a `yes` or a `no` (the schema `ContactAdSharingSet`); on the same moment a `no` wins, and an opt-out from marketing messages keeps the state `no`. Reading needs `contacts.view`, recording `contacts.manage`.
- `ContactAdSharing`: each record in `history` carries `confirmed`. `false` is a `yes` from a form, a lead or a webhook while the person's answer was `no`: it is shown, never counts, and staff confirm it by recording a `yes`.
- `GET /v1/contacts/{id}/ad-sharing`: the `Allow` header says whether the caller may record a choice (`GET, POST`, or `GET` only).
- A form field map of the kind `consent` may have the target `{purpose: ad_sharing, choice}` (`yes` or `no`): a ticked box records the person's yes or no to sharing results with ad platforms. It needs no phone or e-mail; an unticked box records nothing.
- New guide: [Sending leads to an incoming webhook](incoming-webhook.md). Any website builder, form tool or booking tool can send a lead to the address of a business's incoming webhook, with no token: proven by a signature in the Standard Webhooks format or by the secret in a header. It covers the answers (503 with `Retry-After` is never a wrong secret), repeats, the test header `X-Webhook-Test` and a new secret.

## 2026-12-24

- New: `GET /v1/reports/campaigns` counts leads, qualified, booked, visited and customers of the leads created in a period, per option of one choice field the business maps URL values to (campaign, source, medium), with more rows: `not_mapped`, `no_value` and, for a caller who may not see Contacts on hold, `held`. `GET /v1/reports/campaigns/groups` lists the fields it accepts. Both need `reports.view`.
- `POST /v1/inquiry-stages` and `PATCH /v1/inquiry-stages/{id}` take an optional `counts_as_qualified`: the stage counts as qualified in the campaign report. No stage is marked until the business marks one. `GET /v1/reports/campaigns/qualified-stages` lists the marked stages. Changing a mark also changes past numbers of the campaign report.
- New: `GET /v1/inquiries/{id}/visit` reads the website visit that came with an Inquiry: the first and the latest touch, each with its page, its referring site and the URL values the business keeps (the schema `InquiryVisit`). It never shows a click id or a visitor id.
- `POST /v1/form-submissions` takes an optional `visit` (the schemas `FormVisit` and `FormVisitTouch`, used by `FormSubmission`): the visit that led to the form, as the tracking script's `getVisit()` gives it. It is an extra: a broken or too large visit is left out and never makes a 400. The body may be 16 KiB larger for it; without it the limit stays 48 KiB. An answer named like a click id (for example a hidden `gclid` field) is taken as part of the visit; it stays an answer too only when the business has mapped that field.
- A run of an automation (the run list `/v1/workflows/{id}/runs` and one run) names its Setup in `setup_id`: an automation runs Setup by Setup, one run each. Null for a run made before Setups existed: it belongs to the first Setup.
- `GET /v1/bookings` with a `location_id` may send `new_bookings_held` (always `true` when it is there): new bookings from that Location's outside system may be missing here. Check that system before you offer a time.

## 2026-12-23

- `shared` on a phone or e-mail of a `Contact` counts only the other Contacts you may see. A Contact on hold, or at a Location outside your role, no longer makes it `true`.
- The `id` of a phone or e-mail of a `Contact` is now one id for each Contact: another Contact with the same number reads another id, and the id holds no time. Nothing takes this id as input.
- The list of roles (a staff route, not for client tokens) marks each role with `for_programs` and `client_allowed` (the schema `Role`), so a screen can offer a service client only the roles the API accepts.
- First published version of the guides and the reference.
