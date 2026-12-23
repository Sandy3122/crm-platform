# Receiving webhooks

A webhook is a request from the CRM to your server that says "something changed". It carries ids and codes, never names or values.
**Treat it as a nudge, not as the data.** Requests can come twice, late, in another order, or not at all while your server is down. The
[change feed](syncing.md) always has the full story. The simplest good receiver does one thing: it starts your sync. If you read the
record yourself instead, treat 404, 410 and 301, and the kinds `merged`, `erased` and `removed_from_scope`, as an order to delete your
copy: they are answers, not failures. What to do for each is in [Syncing](syncing.md).

## Add an endpoint

`POST /v1/webhook-endpoints` with a name, your address and what you want to hear about. A client with the right `webhooks.manage`
can do this for itself; a staff member of the clinic can do it for a client. The endpoint needs `changes.view` and the view rights of
its client: what the client may not read at the moment of sending is not sent. The ready role "Partner program" holds `webhooks.manage` and
`changes.view`, and opens Contacts, Companies, Inquiries and conversations, but no Deals or tasks: see
[Getting started](getting-started.md). A client that has the role for single Locations cannot add an endpoint: ask the clinic's staff to.

- The address must be `https`, on port 443, with a host name that leads to a public address. Example:
  `https://hooks.example.com/crm`.
- `subscriptions` names record types and kinds of change. For Contacts, take `merged`, `erased` and `removed_from_scope` as well as
  `created` and `updated`: they tell you to delete a copy.
- `signature_scheme` is `v2a` when you leave it out. Take `v1` only if your platform cannot check Ed25519 signatures.

The answer holds the endpoint's `id` and its key. Save both. With `v2a` the key is public (`whpk_...`). With `v1` it is a secret
(`whsec_...`) that is shown **once**: if you lose it, make a new key.

## What arrives

A `POST` with a JSON body: `type`, for example `contact.updated`; `timestamp`, the time of the change; and `data`, the entry as
[`GET /v1/changes`](syncing.md) shows it. Three headers belong to it:

| Header | Content |
|---|---|
| `webhook-id` | the id of this message. It stays the same when the message is sent again |
| `webhook-timestamp` | the time of sending, in seconds |
| `webhook-signature` | one or more signatures, separated by spaces, each with its scheme in front: `v2a,...` or `v1,...` |

Changes that came from a backup, a move, an import or a changed setting (`origin` is `restore`, `migration`, `import` or
`parameter_change`) are only in the feed. There can be very many of them at once.

## Check the signature

Anybody can send a request to your address, so check every one before you use it. The signatures follow the Standard Webhooks
specification, and there are ready libraries for many languages. This is the whole check in Node.js, for both schemes:

[samples/verify-webhook.mjs](samples/verify-webhook.mjs)

- Take the body **as it arrived**, byte by byte. If you read the JSON and write it again, the signature no longer fits.
- `v2a`: Ed25519. Signed is the SHA-256 hash of `endpoint id.webhook-id.webhook-timestamp.body`. The endpoint id is not in the
  request: configure it, together with the key.
- `v1`: HMAC-SHA256 of `webhook-id.webhook-timestamp.body`. The key is the part after `whsec_`, decoded from base64.
- Refuse a message whose `webhook-timestamp` is more than 5 minutes away from your clock. Somebody may be sending an old copy.
  A real repeat gets a new time and a new signature.
- Accept the message when one signature fits one of the keys you trust. The request does not say which key was used.

Test your own check with these values. The message must be accepted at the time in `webhook-timestamp`, and refused when you change
one character of the body:

[samples/webhook-example.json](samples/webhook-example.json)

## Answer

[samples/receiver.mjs](samples/receiver.mjs)

- Answer with any 2xx **within 15 seconds**. Put the work in a queue and do it afterwards.
- Ignore a `webhook-id` you have dealt with.
- Do not rely on the order. If you use `version`, keep the highest one, compared as a number.
- A redirect is not followed. It counts as a failure.
- If your server needs 5 seconds or more, it gets one request at a time for the next 10 minutes.
- At most 2 requests are open at the same time, and about 5 a second are sent.

`POST /v1/webhook-endpoints/{id}/ping` sends a test message. Its `type` is `webhook.ping` and its `data` is empty. It is signed like all
others and is tried once.

## When your server does not answer

A failed message is sent up to 10 times in about 3 days: after 5 seconds, 5 minutes, 30 minutes, then 2, 5, 10, 14, 20 and 24 hours, each
a little earlier or later.

| Your answer | What happens |
|---|---|
| 2xx | done |
| 410 | the endpoint is turned off (`disabled`) at once |
| 429, 502, 503, 504 | we slow down and try again. `Retry-After` is respected, up to 3 days |
| anything else, or nothing | a failure |

- After 5 failures in a row the endpoint is `failing`: one message at a time is tried until one gets through.
- When nothing gets through for the whole time, at the latest 91 hours after the first failure, the endpoint is `paused`. Nothing
  more is sent.
- `GET /v1/webhook-endpoints/{id}/health` shows the state. `POST /v1/webhook-endpoints/{id}/enable` turns a paused or disabled endpoint
  on again.

**What was missed comes from the feed.** After a pause nothing is sent for the time in between. Run your sync from its last cursor:
that is complete, and faster than messages one by one. For a single message, `GET /v1/webhook-endpoints/{id}/deliveries` lists the last 30
days (without the messages that were not sent because you may not read the record) and `POST /v1/webhook-endpoints/{id}/deliveries/{delivery_id}/replay` sends a `dead` one again, with the same `webhook-id`.

While the clinic is suspended or in maintenance nothing is sent. It follows afterwards.

## Change the key

1. `POST /v1/webhook-endpoints/{id}/rotate-key`. The answer holds the new key.
2. Add the new key to the keys your receiver trusts, and keep the old one. For 24 hours every message carries two signatures, one by
   each key, so nothing is lost while you do this.
3. After 24 hours remove the old key.

If the old key was seen by somebody, add the new one and then end the old one at once with
`POST /v1/webhook-endpoints/{id}/previous-key/revoke`. A second change during the 24 hours is refused with 409
`key_overlap_active`.

An endpoint belongs to one client. When that client is disabled, the list `keys` of its endpoints is empty and
the endpoints can only be deleted: add new ones for the new client.
