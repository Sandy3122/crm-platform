# Gallabox contract facts (read 2026-11-19)

Source: the public Gallabox API documentation, https://api-docs.gallabox.com/ (a Postman-published collection; the page is
rendered by JavaScript, so the facts below come from the collection the page loads, version tag `latest`, read on
2026-11-19). Nothing here was called live: no request was sent to Gallabox. Everything marked **Not stated** is a question
for Gallabox, never an assumption. Synthetic or example values only.

## 1. Connection and authentication
- Production host: `https://server.gallabox.com`; paths start with `/devapi`.
- Every request carries two headers: `apiKey` and `apiSecret` (the account's key pair, from the Gallabox Settings page).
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
- Optional `replyTo:{assigneeType:"bot"|"user"|"team", assigneeId, overrideAssignment}` decides who owns the reply; messages can be sent as a user, as a bot or as a "notification" (assigned to nobody, appears in Unassigned when the patient replies).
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
