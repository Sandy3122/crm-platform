# Runbook: the work queue cannot save a result, or cannot take work (PADR-049)

A worker runs an item and then saves how it ended. When the database refuses that, the item stays claimed until its lease ends and
is then run again. Nothing is marked done, and its failure is not counted, so an item that can never be saved goes round for ever.

| Event code | Meaning | First look |
|---|---|---|
| `work.outcome_not_saved` | one result was not saved (`work_kind`, `pool`, `error_code` = the database's code); counter `work_outcome_not_saved_total` | one or a few at the same moment: the database was away for a short time, nothing to do |
| `work.item_never_saved` (**alert**) | an item was not saved, and its attempt before was not saved either (`work_item_id`, `attempt`), whichever workers ran them. Also after a crash or a deployment that cut one attempt off, followed by one failed save: then once only | if it came once, right after a crash or deployment, and the item has ended since: nothing to do. Else the steps below, the same day; at once for a kind that sends messages or writes to Unite |
| `work.poll_failed` | a pool asked for work and the database did not answer, so it took nothing in that round (`pool`, `error_code`, `count` = failures of this pool with this code since its last line). At most one line a minute for each pool and code; counter `work_poll_failed_total` counts each one. Only the counter is the full number: the log is limited, and failures after the last line stand in no line | one line can stand for up to 60 seconds of failures: look at `work_poll_failed_total`, not at the number of lines. The counter stands still: a restart or a short lock, nothing to do. It goes on rising: the steps below, at once |
| dead letter with code `key_clash` | an item had to go back to waiting while another with its dedupe key waited for different work (another record, person or Location, or for a kind with `suspendedByItem` another answer to suspension), or its kind declares `deleteWithheldResult` | a code defect: the kind's dedupe key must name what differs. The waiting item runs; ask for the dead one's work again |
| `unite.watch_rearmed` | the watch of a Unite connection had ended (dead, or stopped while the connection was off) and was started again | the dead letters of kind `unite.watch`: if there is one, why did it die? |

Steps for `work.item_never_saved`:
1. Look up `error_code` in the PostgreSQL list of error codes. `23...` is a broken rule of a table, `42...` a missing table, column or
   right (an old or too new release against this schema?), `40...`, `53...`, `57...` and `unknown` often mean load or a restart.
2. The result of an outside call may exist although the item looks unfinished. For a kind that sends or writes outside, check
   there before anything is run again by hand.
3. Fix the cause and deploy. The item then ends by itself after its next lease: do not edit `platform.work_item` by hand.

Steps for `work.poll_failed` that goes on. Nothing is lost: the items stay `ready` and start when a round succeeds. But until then
this pool sends no message and runs no job. Do not trust the gauge of the oldest due item meanwhile: it asks the same database, and when that
question fails too, the gauge keeps its last value.
1. `error_code` `57014`: the claim passed the statement time limit (5 s, `CRM_DB_STATEMENT_TIMEOUT_MS`). Look for a session that holds a lock
   on `platform.work_item` (`pg_stat_activity` with `pg_blocking_pids`). A query somebody left open: end it. A migration that is
   running: ask who runs it first.
2. No lock: the query itself is slow. As the owner of the tables run `vacuum (analyze) platform.work_item, platform.tenant`; after a large
   backlog the old statistics give a bad plan. It does not stop the queue.
3. Still slow: check that the setting `jit=off` of the dispatcher arrives. Both checks only read:
   - Open a session with the worker's own options, at the same address as the worker (so through the same pooler, if there is one), as
     `crm_dispatcher`: `PGOPTIONS='-c jit=off' psql ...`, then `show jit`. It must say `off`. `on`, or a refused connection: something in between
     does not pass the connection's `options` on (PgBouncer does not, unless configured for it). This is the check of the setting.
   - The plan of the claim, asked for in that session, shows why it is slow (cost, whole-table reads). It says nothing about the setting: with
     `jit` off a plan never has a part `JIT`. Put `explain (generic_plan)` before the text of the claim. The text is in
     `src/platform/work/claim-query.ts`: write `$1`, `$2` and so on in place of each `${...}`, no values needed. The database's log should also have it under the cancelled statement (`STATEMENT:`), but that way
     has not been tried.
   **Never `explain analyze` the claim, not even in a transaction that is rolled back.** It really runs the claim: the
   items are taken, and wait for the end of their lease; rolled back, they are still locked meanwhile.
4. `econnrefused`, `57p01`, `57p03` or `53300`: the database is away, restarting, or has no free connection. The worker goes on by itself.
5. `unknown`: the error had no code, most often a connection that broke off. Treat it like 4; if it goes on, read the database's log of
   that minute.
6. `42501` or another `42...`: a missing right, table or column: the release and the schema do not belong together.

Do not restart the worker to repair this: the loop goes on asking by itself. No line does not prove that all is well: a connection attempt
that gets no answer at all has no time limit of its own, so that round neither ends nor fails.

The alert `work.item_never_saved` needs no memory of a worker: the claim shows that the attempt before was never saved. It is a log line, like the other work-queue
alerts; whoever sets up the log alarms on AWS makes one for this event code (one line is enough) and may add one on `work_outcome_not_saved_total` and on `work_poll_failed_total`
rising for 15 minutes.
