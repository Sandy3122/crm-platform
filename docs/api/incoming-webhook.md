# Sending leads to an incoming webhook

An incoming webhook takes leads from any website builder, form tool or booking tool that can send a request to an address. You need
no token and no code of your own. The business makes the incoming webhook in its settings, maps the fields, and switches it on.

Send from a server, never from a visitor's browser: the secret would be visible in the page. For a form on your own website, use our
form or our tracking script instead.

## What the settings give you

| Item | What it is |
|---|---|
| Address | The address of the API, then `/v1/public/lead-sources/` and the public id of the incoming webhook. The public id only picks the incoming webhook; it proves nothing |
| Secret | Starts with `whsec_`. It is shown once, when it is made. Keep it like a password. It never goes in the address |

## Send a lead

Send a `POST` to the address, with the lead in the body. JSON, form data and multipart form data are read; JSON sent as text, and JSON
inside one form field, are read too. At most 64 KiB. Nested fields and lists are fine: each value gets a path, for example
`contact.phone` or `answers[0].text`. A list of name and value pairs gets the name in its path, for example
`answers[name=email].value`, so a skipped question does not move the others.

Prove that the lead comes from you in one of two ways. Use the first one your tool can do.

1. **A signature** (best). Send the three headers of the Standard Webhooks format, the same we use when we send to you:
   `webhook-id` (an id of this delivery), `webhook-timestamp` (seconds since 1970, at most 5 minutes from our clock) and
   `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `webhook-id.webhook-timestamp.body`, with the secret after `whsec_`
   decoded from base64 as the key). See [Receiving webhooks](webhooks.md) for how the signature is made. A signature protects
   the body, and an old delivery cannot be sent again.
2. **The secret in a header.** Send `X-Webhook-Secret` with the whole secret, or `Authorization` with `Bearer` and the secret. Use
   this only when the tool cannot sign: anyone who sees one request can send leads with it.

When a signature header is sent, the signature must be right. The secret header is then not looked at.

## The answers

| Answer | What it means | What to do |
|---|---|---|
| 202 | Stored. The lead is made within seconds, through the business's field map | nothing |
| 400 | The body is larger than 64 KiB, or cannot be taken | send a smaller body |
| 401 | No proof, a wrong secret, or an address we do not know. These all look the same | check the address and the secret |
| 403 `paused` | The business has paused this incoming webhook. Nothing was stored | ask the business |
| 429 | Too many deliveries in a minute | wait the seconds in `Retry-After`, then send again |
| 503 | We cannot take it at this moment, for example while the business is being moved | wait the seconds in `Retry-After`, then send the same delivery again |

A 503 is never a wrong secret. Do not stop sending after a 503: send the same delivery again later. Most tools do this by themselves.

## Repeats are safe

Sending the same lead twice makes one lead. We know a repeat by the first of these that fits:

1. **The id field.** The business can name one field that is the lead's id in your tool, for example `lead.id`. The same id makes one
   lead. If the same id comes again with other content,
   or more than 24 hours later, it is kept for the business to decide, never lost.
2. **The `webhook-id`** of a signed delivery.
3. **The same body** within 24 hours.

So when you are not sure whether a delivery arrived, send it again.

## Test first

A new incoming webhook starts in test mode. A delivery in test mode makes no lead: the settings show its field names (and, for a short
time, its values), so the business can map them. When the map is ready, the business switches it on.

After that, send a test with the header `X-Webhook-Test: true`. It is kept as a test and makes no lead. Without that header, every
delivery to a switched-on incoming webhook is a real lead.

## A new secret

When the business makes a new secret, it works at once. The old one works 24 more hours, so you have time to change your tool. If a
secret leaked, the business can stop the old one at once.
