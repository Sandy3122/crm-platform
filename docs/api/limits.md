# Limits

## Calls

| What | Limit |
|---|---|
| all clients of a clinic together | 60 calls a minute |
| one client | 30 calls a minute |
| the token address, for one client | 30 calls a minute, counted separately |
| search | 60 calls a minute, and 4 at the same time for the clinic |

These are the numbers today. They can be set differently for the service as a whole, so do not build them into your program: go by
the 429. They are the same for every plan.

Too many calls answer 429 `rate_limited`, and `Retry-After` says how many seconds to wait. Refused calls are counted in the client's
usage as well. The answers have no headers that show how many calls are left.

Work with it like this: read lists with `limit=200`, use the [change feed](syncing.md) instead of reading everything again, use one
token for 15 minutes, and do big jobs at night. A staff member can see your calls per day with
`GET /v1/service-clients/{id}/usage`.

## Webhooks

| What | Limit |
|---|---|
| endpoints of a clinic | 3 or 10, by its plan. One more is refused with 403 `plan_limit_reached` |
| requests to one endpoint | 2 at the same time, about 5 a second |
| time for your answer | 15 seconds |
| test messages | 6 a minute for an endpoint, 20 for the clinic |
| sending again | 60 a minute for an endpoint, 120 for the clinic |

## Time

| What | How long |
|---|---|
| access token | 15 minutes |
| `Idempotency-Key` | 24 hours |
| old key after a change, client or webhook | 24 hours |
| entries of the change feed | 30 days |
| list of webhook deliveries | 30 days |
| 410 for an erased Contact, then 404 | 35 days |

## Sizes

A page holds at most 200 records. The longest text of each field is in the reference.
