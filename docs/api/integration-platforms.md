# Using an integration platform

An integration platform connects programs by steps that you set up on a screen. It can work with this API if it can do the following.

| It must be able to | Why |
|---|---|
| sign a JWT with a private key, or run a small piece of code | to get a token. There are no API keys or passwords that last |
| keep a value from one run to the next | the token (15 minutes) and the feed's cursor |
| set request headers | `Authorization`, `Idempotency-Key`, `If-Match` |
| wait and try again after a 429 | see [Limits](limits.md) |

If yours cannot sign a JWT, put a small server of your own in between: it fetches the token and passes the calls on. Never give the
private key to a service that shows it in clear text.

## Recommended: ask on a timer

1. Every 5 minutes, get a token when the old one is nearly over.
2. Call `GET /v1/changes` with the cursor you kept. Go on until `next_cursor` is null.
3. For each entry, read the record and pass it on.
4. Save `resume_cursor` **last**. If a step fails, the next run does the same entries again, and nothing is lost.

This needs no public address and no signature check, and it survives a day of failure without any repair. For the first run, and
after a 410, follow [Syncing with the change feed](syncing.md).

## With webhooks

Use a webhook only to start the steps above earlier. Before you trust its content, the platform must check the signature over the
body as it arrived. Many platforms hand you only the read JSON, and then the check is not possible. In that case use nothing from the
request: start the run, and read the feed.

Answer at once, before the other steps run: after 15 seconds the message counts as failed. If the platform cannot check Ed25519
signatures, choose the scheme `v1` for the endpoint. See [Receiving webhooks](webhooks.md).

## When you write to the CRM

- Make the `Idempotency-Key` from something that stays the same when the run is repeated, for example the id of the run and the
  number of the step. A new random key in every attempt would create the record twice.
- To send the entries of a form on your own website, use `POST /v1/form-submissions`. It needs the right `forms.submit`, and it
  makes the Contact and the Inquiry for you. Send it from a server, never from the visitor's browser: the token would be visible.
- Your own changes come back to you through the feed. Compare before you write, or two systems will change the same record for ever.
