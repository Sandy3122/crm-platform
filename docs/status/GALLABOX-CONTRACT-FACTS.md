# Gallabox contract facts (read 2026-11-19)

Source: the public Gallabox API documentation, https://api-docs.gallabox.com/ (a Postman-published collection; the page is
rendered by JavaScript, so the facts below come from the collection the page loads, version tag `latest`, read on
2026-11-19). Nothing here was called live: no request was sent to Gallabox. Everything marked **Not stated** is a question
for Gallabox, never an assumption. Synthetic or example values only.

## 1. Connection and authentication
- Production host: `https://server.gallabox.com`; paths start with `/devapi`.
- Every request carries two headers: `apiKey` and `apiSecret` (the account's key pair, from the Gallabox Settings page).
- UAE accounts need the `x-region: AE` header (Gallabox support, 2026-12-31). Without it Gallabox answers 401 for a UAE account. Other regions send no region header. Confirmed by the owner with a curl send to `POST /devapi/messages/whatsapp`. Stored with the key pair (M15-S8).
- Identifiers used in paths and bodies: `accountId` (the Gallabox account) and `channelId` (one WhatsApp channel, that is one number).
- Request bodies are JSON in the examples (the introduction also says "form-encoded"); responses are JSON only. Reads are GET, writes are POST (some PATCH, PUT, DELETE exist).
- One GET variant of send puts `apikey` and `apisecret` in the query string. **We never use it** (secrets in URLs).
- **Not stated:** key rotation, per-key scopes, a sandbox or test mode, a status or uptime page, an SLA.

## 2. Rate limits
- Response headers `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (UTC epoch seconds) are "the authoritative source".
- Over the limit: HTTP 429 with body `{"status":"TOO_MANY_REQUEST","message":"API rate limit exceeded. Please try again in 60 seconds"}`. The example shows a limit of 60; the real limit per method is **not stated**.

## 3. Send (one endpoint for everything)
- `POST /devapi/messages/whatsapp` with `{channelId, channelType:"whatsapp", recipient:{name, phone}, whatsapp:{type, ...}}`.
- Types: text, contact, product (single, multiple), image, video, document, audio, sticker, button, list (session messages) and `template` (with `templateName`, `bodyValues`, header and button values; templates for catalog, multi-product, URL button, PDF, image, form, payment, coupon, authentication, location).
- Ownership of the conversation: optional `replyTo:{assigneeType:"bot"|"user"|"team", assigneeId, overrideAssignment}` or `botId` assigns it; **notification mode is `context:{type:"notification"}`** (assigned to nobody, appears in Unassigned when the patient replies). Corrected in the second pass (section 11): the first pass named `replyTo` for notification mode.
- Success: `202 {id, status:"ACCEPTED", message:"Message received and being sent to recipient"}`. Acceptance is not delivery.
- Phone numbers go as digits with the country code (`917825877730`); contacts echo them as `+91...`.
- **Not stated:** an idempotency key or a client-supplied message id on send (a repeated POST is a repeated message); maximum template variable length; the 24-hour service window (the docs show "session message" types but never state the rule); what happens to a template send that Meta rejects after acceptance (we learn it from the failed-status webhook).

## 4. Delivery status
- Pull: `GET /devapi/accounts/{accountId}/messages/{messageId}/status` returns `{id, recipient_id, timestamp, status, localMessageId}`; the example status is `read`.
- Push (webhook `Message.WA.Status.Received`): `{id, status, timestamp (epoch seconds as text), errors[], recipient_id, localMessageId}`.
- Status set in the type definition: `unknown, sent, received, delivered, read, failed, deleted, error`. A stored message also shows `statusLog` entries (for example `queued`) and `retryable`.
- Failure (webhook `Message.WA.Status.Failed`): `errors[]` with Meta's numeric `code` (example 131026 "Message undeliverable"), `title`, `message`, `error_data.details`.
- `localMessageId` is Gallabox's own id for the message; whether the send response returns it is **not stated** (the send response shows `id` only).

## 5. Webhooks
- Managed through the API: `POST /devapi/webhooks` (`requestUrl`, `events[]`), list, get, update (PATCH), delete. A webhook record has `disabled`, `requestMethod:"POST"`, `requestFailedCount`, `skipDisable`. So **a webhook can be disabled after repeated failures**; the threshold is **not stated**.
- Events found: `Message.Received`, `Message.Flow.Received`, `Message.WA.Cart.Received`, `Message.WA.Interaction.Received` (reactions), `Message.WA.Payment.Status.Received`, `Message.WA.Status.Received`, `Message.WA.Status.Failed`, `Template.Status`, `Contact.Created`, `Contact.Updated` (also written `Contact.Update`), `Contact.Tag.Mapped`, `Contact.Tag.Unmapped`, `Conversation.Create`, `Conversation.Update`, `Conversation.Resolve`, `Conversation.Followup`, `Conversation.UnAttended`, `Conversation.Tag.Mapped`, `Conversation.Tag.Unmapped`.
- `Message.Received` carries `id`, `conversationId`, `accountId`, `channelId`, `channelType`, `localMessageId`, `contactId`, `whatsapp:{id (the Meta wamid), from, time, status, type, context, text|interactive|...}`, `contact:{id,name}`. The whole message is in the payload (text and the sender's number): **personal data**.
- `Template.Status` carries `name, new_status, language, rejected_reason, id`.
- A webhook object in a response shows a `secret` field that holds an encrypted-looking value. The docs never say what it is for.
- **Not stated (all of these block a safe design until Gallabox answers):** how a webhook call is authenticated (no signature, HMAC, timestamp or shared-secret header is documented); retries (count, spacing, any replay of missed events); event ordering; delivery guarantee; the maximum body size; whether one event can arrive twice.

## 6. Contacts and consent
- `POST /devapi/contacts/upsert` creates or updates by email or phone; contacts have `messageOptIn` and `marketingOptIn` flags, tags, custom `fieldValues`, `contactOwnerId`, and company.
- Get by id or phone, search (`search`, `limit`, `page`), count, filters, add, bulk list. No delete-contact endpoint appears in the collection (**erasure of a patient in Gallabox is not documented**).
- Broadcast: `POST /devapi/accounts/{accountId}/broadcasts` (template, segments, `sendMessageOnlyOptIn`, schedule). We do not use it: our own send path owns consent and the cadence.
- **Not stated:** how an opt-out keyword typed by the patient is handled by Gallabox (it may flip `messageOptIn` itself); whether our platform's consent record and Gallabox's flag can disagree.

## 7. Templates
- `GET .../whatsappTemplates` and `GET .../whatsappTemplates/{id}` (read only): `status` (example `approved`), `name`, `language`, `category` (example `UTILITY`), `components`. **There is no create, edit or delete of templates through this API**; templates are made in the Gallabox app and approved by Meta.
- A category change is visible only as a `Template.Status` webhook or by listing again. **Not stated:** a dedicated re-categorization event.

## 8. Conversations, users, other
- Conversation assign, unassign, change team, resolve, tag, mention (by id or by phone and `channelId`); users invite, list, availability, delete; team map and unmap; `POST .../messages/whatsapp/mark-as-read` with `typingIndicator`; a click-to-WhatsApp conversion call, `POST .../channels/{channelId}/ctwa/conversion`.
- The CTWA call is outbound (we tell Gallabox about a conversion). **Not stated:** whether an inbound webhook carries the click-to-WhatsApp referral (ad id, headline) that PADR-052 first-touch needs.

## 9. Not covered by the docs at all
Data storage region and sub-processors; health-data or medical stance; retention and deletion of message content; encryption at rest; audit log; number porting in or out; who owns the WhatsApp Business Account (ours or Gallabox's); quality rating and messaging-limit tier events; sandbox. These are owner questions in section 10.

## 10. Questions for Gallabox (send in writing, keep the answers here)
1. How is a webhook request authenticated (signature, header, IP range)? What is the `secret` field of a webhook for?
2. Retry count and spacing; replay or event-history API; ordering; duplicate delivery; after how many failures is a webhook disabled?
3. Is there an idempotency key or client message id on send? Does the send response return `localMessageId`?
4. Real rate limits per method and account; limits per channel.
5. Where is data stored (country and cloud region), who are the sub-processors, how long is message content kept, how is a patient's data deleted on request, and do they accept health data (UAE and India)?
6. Whose Meta business account holds the number; can the same number also be used on another API; what is the exit and number-porting process?
7. Does the inbound webhook carry the click-to-WhatsApp referral object?
8. Are quality-rating, messaging-limit and template re-categorization changes delivered as events?
9. Does Gallabox itself auto-reply, run bots or change `messageOptIn` on a keyword like STOP for our channel?
10. Sandbox or test number for development; pricing per message and per API call; any minimum plan for API and webhook access.

## 11. Second pass (2026-11-19): re-read of the full collection against sections 1 to 10
Method: the whole Postman collection (62 endpoints, every folder description, every request body and every response example) was read again; nothing was called live. Section numbers refer to the sections above. Corrections first, then new facts, then new questions.

### Corrections to the first pass
- **Notification mode** is `context:{type:"notification"}` (section 3 fixed). `replyTo` and `botId` only assign.
- **Status and template webhooks carry no `accountId` or `channelId`.** `Message.WA.Status.Received` and `.Failed` hold only `id`, `status`, `timestamp`, `errors[]`, `recipient_id` (also under `message.recipient_id`) and `localMessageId`. `Template.Status` holds only `name`, `new_status`, `language`, `rejected_reason`, `id`. Only `Message.Received` (and the conversation and contact events) carry `accountId` and `channelId`. Authenticity of status and template events therefore rests on the path token plus a match of the message id or template id to our own records (PADR-081 item 5, revised).
- **The `secret` field appears only in the List Webhooks response**, not in create, get or update responses (section 5).
- **Timestamp formats differ:** the status webhook gives `timestamp` as epoch seconds in a string (`"1722247579"`); the status GET gives an ISO 8601 string (`2024-07-11T10:19:11.157Z`).

### New facts
- **No error response is documented anywhere.** Every example in the collection is 200, 201 or 202; the only error body is the 429 text. The shapes of 400, 401, 403, 404 and 5xx are unknown, so the client must treat any non-2xx without relying on a body.
- **The inbound text message shape is not shown.** The only `Message.Received` example is an `interactive` flow reply (`nfm_reply`). We assume `whatsapp.type:"text"` with `whatsapp.text.body` (the outbound shape), but it is **not documented**: an inbound message of a shape we do not recognise is parked, never dropped, never guessed.
- **`List WhatsApp Templates` returns the whole channel record inside every template**, including the provider's `accessToken`, `apiKey`, `adminUsername`, `adminPassword`, `apiEndpoint`, `webhookUrl` (the docs example shows a 360dialog endpoint, so Gallabox runs on a BSP), `wabaId`, `whatsappNumber`, `mode`, `provider`. Rule for the client: parse only the whitelisted template fields (`id`, `name`, `language`, `category`, `status`, `components`, `channelId`), never log, store or forward a raw response, and never hold the object longer than the parse. Raise it with Gallabox as a security matter (question 15).
- The same channel record shows **Gallabox-side settings that can act on our patients**: `autoReply`, `welcomeMessage`, `awayMessage`, `reEngagementMessage`, `workingHours`, `assignmentRules`, `botId`, `autoUpdateMsgOptin`, `optInBodyText`, `optOutBodyText`, `subscribeBackButtonText`. So Gallabox very likely has its own opt-in and opt-out keyword handling with an automatic reply, and flips `messageOptIn` itself. No API changes these; the tenant must switch them off in the Gallabox app (connection screen checklist, PADR-081 item 9).
- The same record shows **`currentQualityRating`, `currentTier`, `broadcastLimit`, `fbAccountStatus`**, readable through the template list (a poll, not an event). Usable for the health check by reading those four fields only.
- The **template send body has no `language` field**: a template is addressed by `templateName` alone. Whether two languages of one name can exist, and which one is sent, is **not stated** (question 13). `bodyValues` is an object keyed by variable name (`CustomerName`) or position.
- **Mark as read** accepts `identifier` described as `phone_number_or_bsuid`: a sender can be identified by a WhatsApp business-scoped user id instead of a phone number. So an inbound sender may have **no phone number** (question 14); identity resolution must not assume one.
- **Click-to-WhatsApp:** the only call is `POST .../ctwa/conversion` with `{phone, eventType:"lead"}`; Gallabox resolves the click id itself from its tracker. No inbound referral object appears in any example (the word "referral" is not in the collection), so first-touch attribution from a WhatsApp ad click is **unavailable** until Gallabox says otherwise.
- The **status log shows repeated entries** (`sent` twice, then `delivered`), so duplicate and out-of-order status events are normal; the "never move backwards" rule is required, not optional.
- **List Webhooks returns every webhook of the account**, including ones that are not ours. Reconcile must act only on a webhook whose URL carries one of our own tokens, never touch the others. A webhook's `requestUrl` is returned in clear in every response: **the webhook list response contains our path token**, so it is treated as a secret-bearing response (never logged or stored).
- The introduction says request bodies are form-encoded, every example is JSON with `Content-Type: application/json`. We send JSON only.
- The introduction refers to an "API Changelog" but gives no link; there is no version in the URL (`/devapi`), so a change can arrive without notice (question 11).

### More questions for Gallabox (continue the list in section 10)
11. Where is the API changelog; how are breaking changes announced; is there a versioned path?
12. What response time and which status codes does a webhook receiver need to return to count as delivered; what are the full values of `Template.Status.new_status`?
13. How is the language chosen when a template send names only `templateName`; can one name exist in more than one language?
14. Will an inbound sender sometimes be identified by a business-scoped user id with no phone number? How does `Message.Received` show it?
15. Why does `List WhatsApp Templates` return the provider's access token and password in each template's channel record? Can it be removed?
16. Is the id in the send response (`202 {id}`) the same `id` as in the status webhook and the status GET? What is `localMessageId` for?
17. What does a webhook call for `Message.Received` look like for a plain text message and for an image, a voice note, a location and a contact card?

## 12. Gallabox support reply (received 2026-11-20)

Source: a written reply from the Gallabox team to our four-point email. They could not match our email to a registered account, so they answered in general terms. These are their statements; none is tested by us yet.

1. **Test access.** No separate sandbox is offered. Use a real account (a subscription or a trial): Settings → API Key → Add New creates the key and secret. They suggest testing the Send Template API against our own test number. **Action for the owner:** create or confirm a Gallabox account (a trial is enough) and a test number. Until then M4-04 can only run against the local fake.
2. **Automatic replies.** Nothing is triggered by default. Auto-replies, opt-in and opt-out messages happen only when a chatbot or automation is set up and assigned. We keep the connection-screen checklist (PADR-081 item 9) because the channel record still lists `autoReply`, `welcomeMessage`, `awayMessage`, `botId` and `autoUpdateMsgOptin`; the checklist now reads "confirm no chatbot or automation is assigned" and we verify it on the first test.
3. **Data location and deletion.**
   - Gallabox servers are in the **United States** (a fact about the provider; where a provider keeps data is handled by the owner's team, not by the build).
   - A single contact can be deleted in the Gallabox account (the app; no delete endpoint is in the API collection). A single contact's message history **cannot** be deleted by hand.
   - Message retention is one setting for the whole account (Settings → Data & Privacy): 3 months, 6 months, 1 year or forever. It deletes messages on all channels, not per person. Consequence for us: erasing one patient's messages in Gallabox is not possible before the retention period ends. Our own copy is the record; the tenant picks the retention period.
4. **Template list security.** Their test showed no access token, key or password in the response. This **contradicts** the collection's example (section 11). We keep the rule: parse only the allowed fields, never log or store a raw response. The check is cheap and the first real call will show which is true.

Still not answered (settle by testing with a real account, not by asking): the inbound text message shape, which language a template name sends, the real rate limits (the response headers tell us), and whether an inbound sender can have no phone number.

## 13. What the client (M4-04) assumes, to be confirmed on the first live call (when the owner supplies a test channel)

Nothing was called live; the fake speaks the collection's literal wire names. Each item below is a choice made where the documentation is silent, and each fails safe.
1. **Who owns a channel.** `health()` calls `GET /devapi/accounts/{accountId}/whatsappTemplates` and is `ok` only when a template of OUR channel id and OUR account id is in the answer. Keys that work but belong to another account (a 404 for the path) or a channel the account does not own are not ok. An account whose channel has no template at all would read as not ok (a real channel normally has at least the system templates). Confirm.
2. **Consent mirror.** `POST /devapi/contacts/upsert` with `phone`, `messageOptIn` and `marketingOptIn` and no `name` (so a real name is never overwritten by a number). The collection's request example shows neither flag; the response shows both. Confirm that the request accepts them.
3. **Re-enabling a webhook.** `PATCH /devapi/webhooks/{id}` with `requestUrl`, `events` and `disabled: false`. The record has a `disabled` field; whether the update accepts it is not stated. Confirm.
4. **Sends** use `context: {type: "notification"}` always, the recipient name is the display name or the number, a template is sent by `templateName` and `bodyValues` with no language (the registry check is the send path's, M4-07).
5. **Status read.** `GET .../messages/{id}/status`; `sent`, `delivered`, `read`, `failed` and `error` map to ours; `received`, `unknown`, `deleted` and the initial `queued` read as `accepted`, which never moves a status.
6. **Quality words.** `currentQualityRating` is mapped from `GREEN`/`YELLOW`/`RED` (or high, medium, low); anything else is `unknown`. Confirm the real values.
7. **No pagination is documented** for the template list or the webhook list (only contacts have `page` and `limit`). The client reads each as one list and treats an answer that is not a list as unavailable, never as empty. If a real account answers a partial page, the reconcile and the health check would miss entries: confirm on the first live call.
8. **Accounts and channels.** Keys used on another account's path are assumed to be refused (401, 403 or 404). Each template is assumed to carry the channel it was made on (`channelId`); if templates are shared across a business account, a second number would read as not ok, which fails safe.
9. **A send with no display name** uses the neutral name `WhatsApp contact`. Whether a send updates the name of an existing Gallabox contact is not stated; if it does, a real name could be overwritten, and the send path (M4-07) must always pass the Contact's real name.
10. **Does a template name its channel?** (M15-S5, 2026-12-30.) The client reads a template's channel from its top-level `channelId`, else from the nested channel record (`channel.id` or `channel._id`; the account from `channel.accountId` or `account.id`). Those nested field names come from our fake and the docs example, not from a documented schema. A channel is claimed for a business ONLY when a template that names it is read with that business's own keys; a template that names no channel is listed but proves nothing, and the connection waits ("Add one approved template in Gallabox to finish connecting"). Confirm on the first live call which fields a real template carries; if none names the channel, every connection would wait and the proof must be found elsewhere.

## 14. Read again 2026-12-24 (for M12-28)

Sources: the same collection (https://api-docs.gallabox.com/, version tag `latest`) and the help page https://docs.gallabox.com/settings/webhooks. Nothing was called live.
1. **How many webhooks.** The example answer of `List Webhooks` holds four webhooks of one `accountId`, each with other events. A webhook record names the account and no channel, and `Create Webhook` takes only `requestUrl` and `events`. So a
   webhook belongs to the account, not to a channel, and an account can have several. **Not stated:** a highest number, and what happens when two webhooks ask for the same events (both are called, the second is refused, or it replaces the first).
2. **An update or a deletion names one webhook by its id** (`/devapi/webhooks/{webhookId}`); nothing says that it touches another.
3. **New: a signature.** The help page says that a webhook with a `Secret` gets the header `x-gallabox-signature`, the base64 HMAC-SHA256 of the payload. Section 5 says no signature is documented; the collection still shows none, and not
   whether `Create Webhook` accepts a secret. PADR-081 item 5 was decided without this. Not used today.
4. **New: retries.** The same page says up to 5 attempts with increasing delays, and that events may be lost when the address stays away.

## 15. Read again 2027-01-02 (M15-TPL-SEND: a template with a variable failed on the live system)

Source: https://documenter.getpostman.com/view/17087523/Tzz7QJTJ (read through its JSON, version tag `latest`). Nothing was called live.
1. **Template variables are named.** The `Message with Variables` example sends `whatsapp.template.bodyValues` keyed by the variable NAME (for example `CustomerName`, `InvoiceNumber`, or `name`, `order_id`), not by position. A template made in the
   Gallabox app with `{{variable_1}}` needs `bodyValues: {"variable_1": "..."}`. An empty `bodyValues` is accepted by Gallabox and then failed by WhatsApp (most likely code 132000, "the number of parameters does not match").
2. **The template list carries the shape.** Each item of `GET /devapi/accounts/{accountId}/whatsappTemplates` holds `components` (`BODY` with `text`, `HEADER` with `format` `TEXT`, `IMAGE`, `VIDEO` or `DOCUMENT`, `BUTTONS`, `FOOTER`,
   `CAROUSEL`), a `variables` list and `isSystemTemplate` (a Gallabox sample). The sync now stores the body, the variable names, the header kind and the sample flag in the registry's `params` (no migration).
3. **Header and button values.** `headerValues` is `{mediaUrl, mediaName}` for a file header. `buttonValues` is documented as an ARRAY of `{index, sub_type: 'quick_reply', parameters: {type: 'payload', payload}}`; our adapter sends an
   object keyed `"1"`, `"2"` (used by workflow reply buttons). Not changed in this task; to confirm on the first live button send.
4. **The failed-status webhook** (`Message.WA.Status.Failed`) carries `errors: [{code, title, message, error_data: {details}}]`. We keep only the integer codes (`message_attempt.failure_codes`); the title and message are not stored.
