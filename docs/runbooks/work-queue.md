# Runbook: the work queue cannot save a result (PADR-049)

A worker runs an item and then saves how it ended. When the database refuses that, the item stays claimed until its lease ends and
is then run again. Nothing is marked done, and its failure is not counted, so an item that can never be saved goes round for ever.

| Event code | Meaning | First look |
|---|---|---|
| `work.outcome_not_saved` | one result was not saved (`work_kind`, `pool`, `error_code` = the database's code); counter `work_outcome_not_saved_total` | one or a few at the same moment: the database was away for a short time, nothing to do |
| `work.item_never_saved` (**alert**) | the same item was not saved three times in a row or more (`work_item_id`, `count`) | the steps below, the same day; at once for a kind that sends messages or writes to Unite |
| `unite.watch_rearmed` | the watch of a Unite connection had ended (dead, or stopped while the connection was off) and was started again | the dead letters of kind `unite.watch`: if there is one, why did it die? |

Steps for `work.item_never_saved`:
1. Look up `error_code` in the PostgreSQL list of error codes. `23...` is a broken rule of a table, `42...` a missing table, column or
   right (an old or too new release against this schema?), `40...`, `53...`, `57...` and `unknown` often mean load or a restart.
2. The result of an outside call may exist although the item looks unfinished. For a kind that sends or writes outside, check
   there before anything is run again by hand.
3. Fix the cause and deploy. The item then ends by itself after its next lease: do not edit `platform.work_item` by hand.

The count is kept in the memory of one worker process: a restart, or a second copy that takes the item, starts it again, so the
alert can come later. The alert is a log line, like the other work-queue alerts; whoever sets up the log alarms on AWS makes one for this
event code (one line is enough) and may add one on `work_outcome_not_saved_total` rising for 15 minutes.
