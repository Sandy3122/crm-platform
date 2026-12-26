# Runbook: sending lead results to ad platforms (M16-12a)

## Emergency stop of one platform

Use it when a platform must get nothing more from us at once: an incident on our side, a request from the platform, abuse.
Nothing is lost: results wait, and the ones that wait too long end `too_old`. A request that is already on its way finishes and is
recorded.

Do both steps, in this order:

1. **The tool, at once** (stops every running process within its next turn, also those not restarted yet). On an operations host
   with the worker's database settings:

   ```
   npm run ops:ad-results-stop -- --platform meta --reason incident            # dry run: lists the businesses, changes nothing
   npm run ops:ad-results-stop -- --platform meta --reason incident --yes      # stops the platform in every business
   ```

   `--reason` is one of `incident`, `platform_request`, `abuse`, `other`. For one business only, add `--tenant <id>`. A business
   in maintenance is stopped too. Each business that changed gets one audit row `ad_result.ops_stopped` (codes only).

2. **The configuration value, then a restart of the workers**: set `CRM_AD_RESULTS_STOPPED=meta` (a comma-separated list, e.g.
   `meta,google`). It covers every business of a process from its start, also one that saves its ad results setting for the first
   time after step 1 (the tool cannot mark a setting that does not exist yet). Setting it in production is an act of operations.

To resume: remove the value from the configuration and restart the workers, then

```
npm run ops:ad-results-stop -- --platform meta --reason incident --resume
```

The resume clears only the platform-wide stop and wakes the senders; a business stopped on its own (`--tenant`) stays stopped until
`--tenant <id> --resume`. Each business that changed gets one audit row `ad_result.ops_resumed`.

How it works: the tool writes a marker far ahead into the pace column `slow_until` of the business's setting (about 100 years
platform-wide, about 200 years for one business). Every writer of that column keeps the later time, so no answer of a platform can
shorten a stop. Exit code 3 means some businesses failed (their ids are printed): run the same command again, it is safe to repeat.

## Google's daily limit

When Google answers that the daily limit is used up, the process sends nothing more to Google, for any business, until the next
midnight in Los Angeles; questions about results Google already took go on. Nothing to do by hand. Another worker process learns it
from its own first answer.

## "Nothing accepted for a day"

The administrators of a business get a Task and an e-mail when a live platform accepted none of its results for more than a day
although results were sent and the connection works. Once per dry spell. The log of ad results shows what the platform answered.
