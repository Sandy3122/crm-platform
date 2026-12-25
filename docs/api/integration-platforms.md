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

To only send new leads, none of this is needed: a tool that can send a request to an address with a secret in a header can use an
incoming webhook. See [Sending leads to an incoming webhook](incoming-webhook.md).

## Recommended: ask on a timer

1. Every 5 minutes, get a token when the old one is nearly over.
2. Call `GET /v1/changes` with the cursor you kept. Go on until `next_cursor` is null.
3. For each entry, read the record and pass it on.
4. **Delete what is gone.** Do this when the read answers 404, 410 or 301, and when `change_type` is `merged`, `erased` or
   `removed_from_scope`: delete your copy, and delete it in every program you passed it on to. See the table below.
5. Save `resume_cursor` **last**. If a step fails, the next run does the same entries again, and nothing is lost.

| You get | What to do, here and in every program after you |
|---|---|
| 404 on the read of an Inquiry, Deal, task, conversation or Company | delete that record only |
| 404 or 410 on the read of a Contact, or `change_type` `erased` | delete the Contact and everything about the person that was made from it. Read again the other records you hold of that Contact |
| `removed_from_scope` | delete the record. For a Contact, delete also its Inquiries, Deals, tasks and conversations |
| 301 on the read, or `change_type` `merged` | delete the old Contact. Read the one named in `merged_into` and pass it on as the record to keep. Its Inquiries, Deals, tasks and conversations are now under the kept one: read those again. When `merged_into` is null, only delete |

**404, 410 and 301 are answers here, not failures.** Many platforms stop a run at every answer that is not 2xx. Set the step that reads
the record so that it goes on for these three. If it stops, step 5 is never reached: the same page is read again for ever, and
the data of a person who was erased stays where you sent it. A 429, a 5xx and no answer at all are failures: then stop, and do not
save the cursor. A 410 `cursor_expired` from `GET /v1/changes` itself is another case: see the next paragraph.

This needs no public address and no signature check, and it survives a day of failure without any repair. For the first run, and
after a 410 from `GET /v1/changes`, follow [Syncing with the change feed](syncing.md).

## With webhooks

Use a webhook only to start the steps above earlier. Before you trust its content, the platform must check the signature over the
body as it arrived. Many platforms hand you only the read JSON, and then the check is not possible. In that case use nothing from the
request: start the run, and read the feed. The run also does the deletions; a webhook alone does not.

Answer at once, before the other steps run: after 15 seconds the message counts as failed. If the platform cannot check Ed25519
signatures, choose the scheme `v1` for the endpoint. See [Receiving webhooks](webhooks.md).

## When you write to the CRM

- Make the `Idempotency-Key` from something that stays the same when the run is repeated, for example the id of the run and the
  number of the step. A new random key in every attempt would create the record twice.
- To send the entries of a form on your own website, use `POST /v1/form-submissions`. It needs the right `forms.submit`, and it
  makes the Contact and the Inquiry for you. Send it from a server, never from the visitor's browser: the token would be visible.
  When the website has our tracking script, pass what `getVisit()` gave the page as `visit`: the lead then keeps the UTM values and
  click ids the business chose. A visit is never a reason to refuse the form. Do not put a click id such as `gclid` among the
  answers: it is taken into the visit, and kept only if the business keeps it. Only a field the business has mapped stays an
  answer as well.
- Your own changes come back to you through the feed. Compare before you write, or two systems will change the same record for ever.
