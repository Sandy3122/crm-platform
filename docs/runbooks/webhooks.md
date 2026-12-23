# Runbook: webhooks to partners (PADR-050, PADR-099)

The platform sends webhooks from pool (c). A receiver that fails is handled by itself: the clinic's administrators are told, and they
turn the endpoint on again in the settings or with `POST /v1/webhook-endpoints/{id}/enable`. Operations acts on the events below only.

| Event code | Meaning | What to do |
|---|---|---|
| `webhook.purge_dead_lettered` | a run of `platform.webhook_purge` failed 8 times. Deliveries older than 30 days, or rows of deleted endpoints, stay for now. Nothing is sent or lost because of it | Read `error_code`. A timeout: look for a long transaction or a slow database. Nothing has to be released: the worker's hourly check queues a new run within a day. If the next one dies too, raise it as a fault |
| `webhook.purge_arm_failed` | the hourly check could not queue the purge for one clinic | Is the database reachable from the worker? The next hour tries again |
