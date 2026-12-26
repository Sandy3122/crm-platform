# Runbook: sending lead results to ad platforms (M16-12a)

## Emergency stop of one platform

Use it when a platform must get nothing more from us at once: an incident on our side, a request from the platform, abuse.
Nothing is lost: results wait, and the ones that wait too long end `too_old`. A request that is already on its way finishes and is
recorded.

Do both steps, in this order:

1. **The tool, at once** (stops every running process within its next turn, also those not restarted yet). On an operations host
   with the worker's database settings:

   ```
   npm run ops:ad-results-stop -- --platform meta --reason incident --operator oncall-1         # dry run: changes nothing
   npm run ops:ad-results-stop -- --platform meta --reason incident --operator oncall-1 --yes   # stops it in every business
   ```

   `--reason` is one of `incident`, `platform_request`, `abuse`, `other`. `--operator` is always required: your short operator
   code from the operators list (letters, digits and `_ . : -`, at most 64), never a person's name or e-mail address (an `@` is
   refused). For one business only,
   add `--tenant <id>`. A business in maintenance is stopped too. Each business that changed gets one audit row
   `ad_result.ops_stopped` with platform, scope, reason and operator code. A turn already checked when the marker is written
   reads it again right before its request and sends nothing (its attempt is given back): a stop written after a turn has begun
   stops every send. Only a status question about a result the platform already took may still go out if it was already under
   way; it sends nothing new.

2. **The configuration value, then a restart of the workers**: set `CRM_AD_RESULTS_STOPPED=meta` (a comma-separated list, e.g.
   `meta,google`). It covers every business of a process from its start, also one that saves its ad results setting for the first
   time after step 1 (the tool cannot mark a setting that does not exist yet). Setting it in production is an act of operations.
   Only this value survives a restore or a move: `slow_until` is not exported, so a business moved in or restored in place
   comes back without the tool's marker, and a restore of the database brings back an older `slow_until` (from before the stop).

To resume: remove the value from the configuration and restart the workers, then

```
npm run ops:ad-results-stop -- --platform meta --reason incident --operator oncall-1 --resume
```

The resume clears only the platform-wide stop and wakes the senders; a business stopped on its own (`--tenant`) stays stopped until
`--tenant <id> --resume`. Each business that changed gets one audit row `ad_result.ops_resumed`.

How it works: the tool writes a marker far ahead into the pace column `slow_until` of the business's setting (about 100 years
platform-wide, about 200 years for one business). Every writer of that column keeps the later time, so no answer of a platform can
shorten a stop. Exit code 3 means some businesses failed (their ids are printed): run the same command again, it is safe to repeat.

## Meta in production

Only the production worker sends to Meta; development, tests and CI cannot (the adapter refuses Meta's address outside production).
A Connect or Swap asks Meta once whether it takes the token, before anything is stored. "Meta did not accept this token" keeps
nothing. Any other answer, or none, saves the connection with `health_code` `not_checked`; the first result shows whether it works.
Before the first real business: the owner's own test dataset (a second dataset: Meta's test code is not a sandbox), one lead-form
lead, and Events Manager shows the event.

## Google in production (M16-14b)

Only the production worker sends to Google, and only when the sign-in client is set (`CRM_GOOGLE_OAUTH_CLIENT_ID` and `_SECRET`,
and the public address); without it Google results wait and the page says sending is not available. Development, tests and CI
cannot reach Google (the adapter refuses Google's address outside production).

- Access tokens live only in the worker's memory, per connection and secret reference, renewed 5 minutes before they end; a
  restart simply asks Google for new ones. Nothing to clean up.
- Google says the sign-in was revoked (`invalid_grant`) or a policy forbids it: the connection shows "access expired", the
  business's admins are told once and press Reconnect. Results wait for that; nothing is lost while they wait.
- Google refuses our own client (`invalid_client`, a deleted client): operations log `ad_results.ops` with code `unusable`;
  the businesses are not told. Fix the client in Google Cloud and the secret store, then the hourly check goes on by itself.
- Fair share: while more than one business is sending, one business may use at most half of what the others left of the minute
  and of the day; a business alone may use everything. Over its share it simply waits (no error, no back-off). Known and
  accepted: when several businesses flood at the same moment, each holds back to its half, so part of the minute can stay
  unused for that minute; nothing is lost, it goes in the next one.
- **Several worker processes.** The counts (the 240 a minute of a process, the shares, the 10 requests in flight) are kept in
  each process's memory. With N workers sending to Google, together they may reach N x 240 requests a minute: above Google's 300
  from 2 workers on. Google then answers 429, every worker slows down and nothing is lost, but results come later. The day's
  100,000 is not counted by us at all: Google's `daily_limit` answer pauses each worker on its first such answer. Before running
  more than one Google-sending worker, give each a lower minute (a shared counter comes only when that is measured).
- Before the first real business: the owner's own Google Ads test account, one lead with a gclid, and the conversion shows in
  Google Ads (it can take hours).

## Daily limits

A platform's `daily_limit` answer says whose limit it is:

- **Our app's** (`app`; Google: the Data Manager limits are per Google Cloud project, 100,000 mutate requests a day and 300 a
  minute, https://developers.google.com/data-manager/api/devguides/limits): the process sends nothing more to that platform, for
  any business, until the next midnight in Los Angeles; questions about results it already took go on. The operations log shows
  `ad_results.ops` with code `daily_limit`, the platform and the business it happened in, once per platform and day per process.
  Another worker process learns it from its own first answer. If it comes often, the shared limit is too small for our volume:
  ask for more quota or send several events per request (M16-14b).
- **One business's account** (`account`): only that business waits until midnight in Los Angeles; the others go on.

Nothing to do by hand for either.

## "Nothing accepted for a day"

The administrators of a business get a Task and an e-mail when a live platform accepted none of its results for more than a day
although results were sent after it went live and after the last accepted one, and the connection works (results that were
accepted, tested or are still being checked do not count). "After the last accepted one" means after the first try of the latest
accepted result, so a late acceptance does not hide refusals tried before it. Once per dry spell. Only the main way counts (the
`results` connection is the one checked): a Meta business that sends only WhatsApp ad leads never gets this notice. The log of ad results shows what the platform answered.
