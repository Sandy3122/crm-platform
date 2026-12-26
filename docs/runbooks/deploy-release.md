# Runbook: deploy a release

Written 2026-12-24. **Never tried: nobody has used it for a real deployment.** After the first one: correct it and take this line away.

Two ways. **Part A:** the first deployment, on an empty database. **Part B:** an upgrade of a system that clinics are using.
Do the steps in this order. When you do not see what a step says you must see, stop there. Do not go on "to see if it works".

Each step says how well it is known:

| Mark | Meaning |
|---|---|
| **[Mac]** | Tried once on 2026-12-24 on a Mac, PostgreSQL 18 in a container, made-up data, from `release/M11` (schema 71) to `35c10f55` (schema 82; the same program and migrations as `1ed400fd`). The Mac was busy, so every time given here is only a hint |
| **[code]** | Read in the code or in a manual, not tried in this order |
| **[never]** | Never run by anybody. Nothing of this platform runs on AWS yet |

**No step was ever run on AWS.** There a managed database gives you a master user with fewer rights than the superuser of the rehearsal.

What must exist before the first deployment is **not** listed here. It stands in the pending table of `docs/status/PROJECT_STATUS.md`
(rows "AWS accounts and the first deployment", "S3 files adapter", "First partner, public address for the API docs, production secret
store", "Indexes after the first deployment"). Read it first: without the files adapter there is no export, restore or offboarding, and
without the secret store no webhook and no deletion of a clinic. Before webhooks run, the worker also needs network rules that keep it out of our own network, and an outgoing address of its own (row "Network rules
for the webhook worker"). Writing to Unite (`writesEnabled`) stays off until M12-28-F1 is done.

## Before both parts

**1. Write down what you deploy.** [Mac] In the folder of the release:

```
git rev-parse HEAD
node -e "import('./src/platform/db/schema-version.ts').then((m) => console.log(m.SUPPORTED_SCHEMA))"
ls migrations/committed | tail -1
```

You must see: the commit of the release tag; `latest` is the number the database must have at the end (called **LATEST** below), and the
last file name starts with the same number. `min` is the lowest number this release starts on. If `latest` and the file differ: wrong or
mixed folder, stop.

**2. The machine you work on.** [code] An operations host that reaches the database, with the same `CRM_DB_*` settings and keys as the API.
`graphile-migrate` is a development package: with `npm ci --omit=dev` there is no migrate command. Install with plain `npm ci`. There
must be no file `.env.local` in the folder: without `NODE_ENV=production` some tools read it.

**3. Settings.** [code] The API refuses to start in production and names the setting when one of these is missing: proxy hops, service token
keys, operator issuers, mail sender, identity keys (`assertApiProductionConfig` in `src/platform/config/index.ts`). **The settings below are
not checked by anybody, so check them yourself:**

- `NODE_ENV=production` for the API, the worker and every command. Without it the production checks do not run. **Passwords and keys come from the secret store into the environment. Never type one in a command:** it stays in the shell's history and shows in the process list.
- `CRM_DB_HOST` and `CRM_DB_NAME`. The API, the worker and every operator command (`npm run ops:…`, `tools/ops`) do not start in production without them (M12-29-F2). An operator command says first which database and host it works on: read that line before you answer anything it asks.
  A wrong value is not caught: with a tunnel the host can look right and still be the wrong database. Look before every command: `echo "$CRM_DB_HOST $CRM_DB_NAME"`.
- `CRM_DB_PASSWORD`. The bootstrap refuses the development password. The API and the worker refuse to start without one, but do not look whether it is the development one.
- `CRM_HTTP_HOST`. Without it the API listens on `127.0.0.1` only and the load balancer cannot reach it. `CRM_HTTP_PORT`: the port, 3000 when it is not set. It must be the port the load balancer asks.
- `CRM_API_COPIES`: the number of API copies. The call limits are counted with it.
- `CRM_WORKER_POOLS` (M15 C4, PADR-055 A): which work pools one worker runs, for example `a`, `b` or `c,d`. Not set: every pool, as one worker did before.
  An empty value, an unknown name or a name given twice stops the start with a message that names the setting. One deployment per pool:
  - **(a)** sends and writes to outside systems, **(b)** polls, inbox, sequencer, timers, most purges **and the scheduler**, **(c)** webhooks and the
    ad-result sender, **(d)** exports, imports, recomputes, search rebuilds and notices, **(e)** AI, 0 copies until AI is on.
  - **The scheduler goes with pool b.** It is every loop that belongs to no pool: the hourly checks of `startHourlySweeps` (admin role top-up, then per
    business the arms of the inactivity and overdue sweeps, usage and renewal notices, purges of raw messages, feed, click ids, WhatsApp codes,
    usage counts and webhooks, tracking and "Working source" setup, webhook keys and senders, Unite watches and the quiet check, ad connections,
    rules and senders, search rebuilds; the clearing of offboarded clinics; the daily decision-due count; the messaging checks), and the 15-second
    loop of `startWorkers` (reporting arms, oldest waiting item per pool, outcome-unknown and reporting alerts). All of them are safe when two copies
    run them at once (dedupe keys and writes that can repeat; at most a warning line twice).
  - **Every pool letter that has work must be in exactly one deployment, and `b` must be in one.** A pool in no deployment: its work waits and
    nothing runs it. Pool b in no deployment: the scheduler runs nowhere either. Each worker without `b` writes `worker.scheduler_elsewhere`
    at its start; a named pool with no work kinds (`e` today) writes `worker.pool_without_kinds`.
  - **Run one copy per pool, above all of `c`.** The places per pool, per business, per webhook endpoint and per ad platform are counted in the memory
    of one process: a second copy of the same pool doubles them.
  - **Database connections:** every process, API or worker, opens up to 18 with the default sizes (`CRM_DB_APP_POOL` 10, dispatcher 2, router 2,
    provisioner, eraser, connector and deleter 1 each), whatever pools it runs. Add up all processes, twice during a rolling deployment, and
    keep the sum below `max_connections` of the database; make `CRM_DB_APP_POOL` smaller for small deployments.
  - **Metrics:** the oldest waiting item per pool comes from the process with `b`, the counters from each pool's own process: collect from every
    deployment, and set an alarm on the oldest waiting item of every pool (the one sign that a pool runs nowhere).
- `CRM_ERASURE_FINGERPRINT_KEY`: the same on the API, the worker and the operations host. **Set it before the first start and never change it later.**
  Without the erasure key no customer with an own number or e-mail can be erased: the request fails and nothing is changed. In a business that already erased somebody, new visits, leads and older messages of unknown people wait until the key is set.
  **The API and the worker do not start in production without it** (M12-20-F2): they stop at once with `CRM_ERASURE_FINGERPRINT_KEY must be set in production`. The operations host is not checked: set it there too.
  **At the start the API and the worker refuse a key when at least 3 erasures were checked and not one fits** (`CRM_ERASURE_FINGERPRINT_KEY does not fit any of the erasures checked …`): the new copies stop and the old ones keep running. Put the right key back into the secret store and deploy again. One erasure that fits is enough to start; erasures that do not fit beside it, fewer than 3 that do not fit, or erasures of a key version that is not configured start with an alarm (`retention.erasure_key_unfit` with a count): look at those businesses (for example after a move) with the developers.
  Every hour the worker checks again, and each logs `retention.erasure_key_unfit` with `reason_code = fingerprint_key_wrong` (or `fingerprint_key_missing`: a key version was dropped) for that business. Nothing stops. Set an alarm on both reason codes. Until a business has erased somebody nothing can be checked: compare the three places by hand now and after each change of secrets. The operations host is not checked.
- `CRM_SIGNUP_DAILY_CAP=0`: signup stays closed until B10 is done. Without the setting it is 50 a day.
- `CRM_DB_IDENTITY_REMOVER_PASSWORD`: only for the bootstrap and the operations host, **never** for the API or the worker.
- `CRM_DB_OWNER_PASSWORD`: the password of `crm_owner`, the owner of every table, who can switch row level security off. Only for the bootstrap (A2, B4) and the migration (A3, B6), **never** for the API, the worker or the operator commands (none of them logs in as the owner). It must differ from `CRM_DB_PASSWORD` and `CRM_DB_IDENTITY_REMOVER_PASSWORD`: with `NODE_ENV=production`, and for every database that is not on your own machine (also under `NODE_ENV=development`), the bootstrap stops when it is missing or the same as one of them, names the setting and changes nothing. A database made by a release before this setting: the first B4 with it gives `crm_owner` the new password: B3 just before still uses `CRM_DB_PASSWORD`, B6 and every later step `CRM_DB_OWNER_PASSWORD`.
- The stores (M15 C1/C2), **the same on the API, the worker and the operations host**, or an offboarding there looks in another store and removes
  nothing: `CRM_AWS_REGION`, `CRM_SECRET_STORE=aws` (with `CRM_SECRETS_KMS_KEY_ID` for our own key) and `CRM_FILES_S3_BUCKET` with
  `FILES_ENCRYPTION_KEY`. A half-set or mixed pair stops the start and names the setting. Without them there is no secret store (no
  Unite, WhatsApp or webhook connection) and no files (exports answer 503), as before. `FILES_ROOT` and `CRM_DEV_SECRETS_DIR` stay refused.
- `CRM_DEPLOYMENT_ID` with either AWS store (letters, digits and dashes, at most 63; for example `crm-live-mumbai`). Every secret is tagged
  `crm:deployment=<id>` and every file name starts with `<id>/`. Choose it once and never change it: secrets and files with another id are
  not found any more. A recovery of production in Hyderabad keeps production's id; a restored copy or a recovery test gets its own.
- **The encrypted connection to the database.** [code] [never on AWS] RDS for PostgreSQL 15 and later refuses a connection without encryption: `rds.force_ssl` is 1 unless somebody changes it
  ([AWS, Using SSL with a PostgreSQL DB instance](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html), read 2026-12-24). Leave it at 1. Our code sets nothing for it, so without these settings nothing connects:
  - `PGSSLMODE=verify-full` for the API, the worker and every command. The database package (`pg` 8.23.1) reads it, switches encryption on and checks the certificate and the name of the server.
  - `NODE_EXTRA_CA_CERTS=<file>`: the certificate file of AWS for your region ([AWS, Certificate bundles by AWS Region](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html)). Node reads it only when a process starts. For `psql` the same file goes in `PGSSLROOTCERT`.
  - Use the address AWS gives the database, not an IP address or another name: the name is checked. Put no `sslmode=…` into `ROOT_DATABASE_URL` or `DATABASE_URL`: it wins over the setting.
  - Never `PGSSLMODE=no-verify`: it encrypts, but does not look who answers.

---

# Part A. The first deployment, on an empty database

**A0. Three repairs must be in the release first, and one dry run on RDS.** [never] Do not run A2 on a production database before all are done. Look in `docs/build/TASKS-M12.md`:

- **M12-29-F1**: status `done` (pull request #296). Without it a bootstrap that stopped half-way says `kept` and `roles ready` at the next run, although the database is not finished.
- **The master user of RDS** (M12-29-F2, see A2): built 2026-12-26 and tried on PostgreSQL 18 with a stand-in user. Still needed: the bootstrap was seen to go through with the real master user, on an empty test database on RDS (the dry run below).
- **M12-20-F2**: the API and the worker refuse to start without the erasure key. Built 2026-12-26: start the worker once without the key in the dry run and see that line.

**The dry run:** an empty test database on RDS with the version and settings of the real one. Go through A2 to A5 there. It must show the roles (above) and **the encrypted connection**:
with the settings of step 3 the bootstrap, the migration, the worker and the API connect. Then look as the master user: `select usename, ssl from pg_stat_ssl join pg_stat_activity using (pid) where usename like 'crm_%'` must say `t` in each row.
Then take `NODE_EXTRA_CA_CERTS` away and start the API once: `/readyz` must say 503. If it still says ready, nobody checks the certificate: stop and ask the developers.

**The catalog check on the RDS database, right after A3 (the migration).** [code, never on AWS] It shows whether the roles of Amazon itself (`rds_superuser`, `rdsadmin` and others) gave one of our roles a membership or a right it must not have.
Run it as `crm_owner`, the same user and password as A3: it can connect and the check only reads the catalog. The master user has no right of its own on that database after the bootstrap, and should not get one for this. Same terminal, with the settings of step 3 (`PGSSLMODE`, `NODE_EXTRA_CA_CERTS`) and `PGPASSWORD` still set from A3:

```
NODE_ENV=production CATALOG_DATABASE_URL="postgres://crm_owner@$CRM_DB_HOST:${CRM_DB_PORT:-5432}/$CRM_DB_NAME" node tools/checks/db-catalog.ts
```

You must see `db-catalog: OK`. Any `FAIL` line (for example `role crm_app: member of …`): stop, no deployment, and send the lines to the developers. They name roles and tables, never data or a password.

If one is open or the dry run failed: stop, no deployment today.

**A1. Backup.** [never] There is no data yet, so there is nothing to save. Switch on the automatic backups of the database **now**, and see one
finished snapshot before the first clinic is made. The keys (identity, second factor, erasure, files) are not in a database backup. Without
them the backup cannot be used in full: keep them in the secret store, and know who can read them.

**A2. Roles and database (bootstrap).** [Mac, as a superuser, with these settings] [never on AWS]

```
NODE_ENV=production npm run db:bootstrap
```

The settings come from the environment, never typed in the command (it would stay in the shell's history): `ROOT_DATABASE_URL` (the master user), `CRM_DB_NAME`,
`CRM_DB_PASSWORD`, `CRM_DB_IDENTITY_REMOVER_PASSWORD` (another one), `CRM_DB_OWNER_PASSWORD` (a third one, for `crm_owner` only). Passwords: ASCII letters, digits and signs, no space.
The name: a-z, 0-9 and _.

**Use `NODE_ENV=production` for every real database, for this command and for the migration.** A tunnel or a socket proxy to a real database looks like your own machine: without the setting nothing protects you there.
With it the tools do not read a developer's `.env.local`.

You must see `bootstrap: <your name> created` and `bootstrap: roles ready`. No shadow database is made. `bootstrap: refused, nothing was changed: …` names the setting that is
missing or unsafe: correct it, run it again (M12-29). `bootstrap: stopped: …`: the database said no; some roles may already be changed, and the
command can be run again. The next run also finishes a database that was only half set up; it says `kept` then
(M12-29-F1).

`… names a database that does not belong to crm_owner`: somebody else made it, for example RDS itself when it was given a database name at creation. Nothing was changed. Give another name in `CRM_DB_NAME`. Or, only
when you have looked and it is empty, a database administrator removes it; then the bootstrap makes it. On RDS leave the field for the first database name empty [never].

**Never two bootstraps at the same time.** [Mac] Of two that were started together one stopped with `tuple concurrently updated`; the other finished, and one more run was fine. One person runs it, on one machine.

**[never on AWS] The master user of RDS (M12-29-F2, built 2026-12-26).** AWS: the master user is `NOSUPERUSER … CREATEDB CREATEROLE NOREPLICATION`, and nobody gets the superuser
([Understanding the rds_superuser role](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Appendix.PostgreSQL.CommonDBATasks.Roles.rds_superuser.html), read 2026-12-24).
With such a user the bootstrap did not work before; now it does:

| Step | Before (2026-12-24) | Now |
|---|---|---|
| make the nine roles | worked | the same |
| make the database with `crm_owner` as its owner | `must be able to SET ROLE "crm_owner"` ([manual](https://www.postgresql.org/docs/18/sql-createdatabase.html)) | for this step only, the master user is made a member of `crm_owner` and taken out again at the end, also when the step fails |
| run it again, also at every upgrade (B4) | `permission denied to alter role` (only a superuser may say "no superuser" or "no BYPASSRLS", [manual](https://www.postgresql.org/docs/18/sql-alterrole.html)) | it does not say them for a role that is already there; after every run it checks that none of the nine roles has more than LOGIN, and stops naming the role if one has |

Tried on 2026-12-26 on PostgreSQL 18 with a stand-in user that has just these rights: `created`, `kept`, `kept`, all migrations, `db-catalog: OK`. The rights end as with a superuser. The extensions belong to the master user.
After the bootstrap the master user has no right of its own on the new database, and no membership in `crm_owner` (the bootstrap checks it at its end and stops if one is left; the next run also takes away one that a killed run left).
**But the master user is as powerful as the owner, and stays so.** It keeps ADMIN on all nine roles, because it made them, and RDS cannot take that away: at any time it can make itself a member of `crm_owner`, or give any role a new password. So:
- keep its password only in AWS Secrets Manager; nobody keeps a copy;
- rotate it right after the bootstrap (and after every later bootstrap or upgrade that used it);
- set an alarm on every login of the master user (RDS log export of connections to CloudWatch, a filter on its user name);
- never give it to the API, the worker or any command other than the bootstrap and step L1 below.
**L1. Extension updates run as the master user too.** The five extensions belong to it, so `ALTER EXTENSION … UPDATE` (after an RDS engine upgrade, when AWS or the developers say so) is run by the master user, on the application database. To connect there it gives itself the membership for that step only, as the bootstrap does, in `psql` on the database `postgres`: `grant crm_owner to current_user with inherit true, set true;`, then connect to the application database and run the update, then back on `postgres`: `revoke crm_owner from current_user;`. Check after: `select 1 from pg_auth_members where roleid = 'crm_owner'::regrole and member = current_user::regrole and (set_option or inherit_option)` gives no row (the next bootstrap stops otherwise). Never as `crm_owner` or an application role.
**Not tried on RDS itself:** what its own roles (`rds_superuser`, `rdsadmin`) and its parameter group add. Go through it in the dry run of A0 before the day of the deployment. If it stops there: stop, no deployment, and ask the developers.

**A3. Migrate.** [Mac: from empty to schema 82, a few seconds] [code: the password in `PGPASSWORD`]

`DATABASE_URL` is `postgres://crm_owner@<address of the database>:5432/<your name>`, **without a password**. The password of `crm_owner` is `CRM_DB_OWNER_PASSWORD`, its own (A2); the application password does not open it.
The database package and `psql` take it from `PGPASSWORD` when the address has none:

```
export PGPASSWORD="$CRM_DB_OWNER_PASSWORD"
export DATABASE_URL="postgres://crm_owner@$CRM_DB_HOST:${CRM_DB_PORT:-5432}/$CRM_DB_NAME"
NODE_ENV=production npx graphile-migrate migrate
```

At the end of the work: `unset PGPASSWORD`.

You must see `… committed migrations executed` and the exit code 0. If it stops with `role crm_… is missing`: A2 was not done. Do A2, then the
same command again. Every migration is all or nothing; those before it stay.

**A4. Check the schema number.** As step B7. Do not leave it out: see there why.

**A5. Start the worker, then the API.** The commands, each with all settings of step 3 in its environment; what you must see stands in step B8:

```
NODE_ENV=production npm run start:worker
NODE_ENV=production npm run start:api
```

**A6. The load balancer.** As step B9.

**A7. Look at it once as a person.** [never] First make the first clinic with `docs/runbooks/create-tenant.md` (dry run first). Only then
open the staff app and let its administrator ask for a sign-in code: the mail must arrive, and the sign-in must work. Before there is a clinic no person exists who gets a code; the app does not say so, so a missing mail would prove nothing.
If the code never comes: `docs/runbooks/mail-sender.md`.

The one-time commands of B11 are for clinics of an older release. On an empty database there is nothing to do for them.

---

# Part B. An upgrade of a system in use

Choose a quiet hour. The clinics can go on working: the old release runs on the new schema [Mac: release M11 on schema 82: a session from
before, change, change feed, incoming message, export]. Do no move, restore or deletion of a clinic on this day, and make no sandbox before B10 is done.

**B1. Backup first.** [never] Make a snapshot by hand and wait for it:

```
aws rds create-db-snapshot --db-instance-identifier <name> --db-snapshot-identifier before-<release>
aws rds wait db-snapshot-available --db-snapshot-identifier before-<release>
```

You must see that the second command ends without an error. If not: no upgrade today. A backup nobody has ever loaded is only a hope: before the
first upgrade with real clinics, load one into a second database and sign in there. Do not run a backup with `pg_dump` at the same time as the
migration: it holds a lock on every table until it ends (see B5).

**B2. Tell the businesses and the partners.** Businesses with active "new lead" automations, when they come from a release older than M12: `docs/runbooks/note-new-lead-automations.md`. (Our proposal: send it before the first deployment that businesses use. The owner has not answered yet: item 23 in `docs/build/TASKS-M12.md`.) The partners, if there are any: The text is under "Note to partners" below. At least one working day before.

**B3. The present state.** [Mac] `DATABASE_URL` and `PGPASSWORD` as in A3. **First upgrade after `CRM_DB_OWNER_PASSWORD` came in** (the database was made without it): here `PGPASSWORD` is still `CRM_DB_PASSWORD`; B4 gives `crm_owner` its own, and from B6 on it is `CRM_DB_OWNER_PASSWORD`.

```
psql "$DATABASE_URL" -XtAc 'select platform.schema_version()'
```

Write the number down. It must be the `latest` of the release that runs now. Lower: the last upgrade was not finished. Find out why before you go on.

**B4. Bootstrap, before the migration.** [Mac] The same command as in A2. A release can need a new role; M12 needs `crm_identity_remover`.
**First upgrade after `CRM_DB_OWNER_PASSWORD` came in:** this run gives `crm_owner` that new password (B3 before still used `CRM_DB_PASSWORD`); set `PGPASSWORD="$CRM_DB_OWNER_PASSWORD"` before B6. Nothing else loses its connection: the API and the worker never log in as the owner.
Read what A2 says about the master user of RDS. Never two at the same time. **It sets the password of every role again.** Give it the present passwords. With another one the
running programs lose the database at their next new connection.
You must see `bootstrap: <your name> kept` and `bootstrap: roles ready`. [Mac] On a database in use it changes no right and waits for no clinic's transaction. `created` instead of `kept`: `CRM_DB_NAME` is wrong, and an empty database was made. Stop, correct the name.

**B5. Look for long transactions.** [never: this query was not tried] As the master user, or a user with the right `pg_monitor`: other users do not see
the times of foreign sessions and get a list that looks empty.

```
select pid, usename, application_name, backend_type, state, now() - xact_start as open_for
  from pg_stat_activity
 where datname = current_database() and xact_start < now() - interval '3 seconds' and pid <> pg_backend_pid()
 order by xact_start;
```

You must see no row. If there is one: a clinic's export, a report or a move is usually done in seconds or minutes, so wait and ask again. A backup: wait
for its end. A session somebody left open (`idle in transaction`): ask the person, then end it with `select pg_terminate_backend(<pid>)`.
A row of `autovacuum worker` "to prevent wraparound" does not give way by itself: wait for it.

Why it matters: [Mac] with one transaction open that had only **read** the table of clinics, the migration waited for it, and every request waited
behind the migration, 5 seconds long. The clinics feel that as a short standstill.

**B6. Migrate.** [Mac] The same command as in A3, right after B5.

You must see `… committed migrations executed` and exit code 0. In the test the eleven migrations of M12 (72 to 82) took less than two seconds together, with one million
feed entries, 300,000 incoming messages and 300,000 lead ids. 000072, 000074 and 000080 grow with the data (about 0.5, 0.2 and 0.6 seconds). New leads waited up to 0.5
seconds, everything else up to 0.2 seconds. The Mac was busy, so these times are only a hint. A database on AWS can be slower; nobody has measured it.

| You see | Meaning | Do |
|---|---|---|
| `canceling statement due to lock timeout` | The migration waited 5 seconds for a lock and gave up, on purpose, so that the clinics do not wait longer. The migration it stopped in changed nothing. Those before it are done and stay | Not an emergency: the old release goes on working. Go back to B5, find the long transaction, then run the same command again: it goes on where it stopped [Mac: gave up at 72, the second run reached 82]. After three times: stop, take another hour |
| `m16-05a: inbound.inbox_lead_source is missing or invalid` (migration 88) | Migration 87 builds an index beside the running system and gives up when any transaction in the database is open for more than 5 seconds. An unfinished index stays behind. Nothing is lost. First check that no transaction is older than a few seconds (`select pid, now() - xact_start from pg_stat_activity where xact_start is not null order by 2 desc limit 5`), then do what the message says: remove the index, run the SQL of migration 87 by hand, and the migration command again |
| `m16-08f1: inbound.message_attempt_recipient_recent is missing or invalid` (migration 95) | The same as the row above, for migration 94: the index was not finished because a transaction was open for more than 5 seconds. No message is lost or held up. Before this migrate, look for old transactions in `pg_stat_activity`. Then, as `crm_owner` and outside a transaction, run `drop index concurrently if exists inbound.message_attempt_recipient_recent;`, run the SQL of migration 94 by hand, and the migration command again |
| `role crm_… is missing` | B4 was left out | B4, then the same command again [Mac: stopped at 78, no old row changed, then reached 82] |
| anything else | Unknown | Stop. Start no new copy. The old release goes on. Keep the output and ask the developers. Never repair the schema by hand |

**Do not start any copy of the new release before B7 is good.**

**B7. Is the schema complete?** [Mac for the number]

```
psql "$DATABASE_URL" -XtAc 'select platform.schema_version()'
SHADOW_DATABASE_URL="${DATABASE_URL}_shadow" npx graphile-migrate status; echo "exit $?"
```

You must see exactly **LATEST** (step 1), and `exit 0`. Exit 1 with a list means that these migrations are still missing [Mac: 80 missing, exit 1;
none missing, `Up to date.`, exit 0]. The tool wants the name of a shadow database but does not open it: it need not exist. Without the name it also ends with 1, with
`Errors occurred during settings validation`: that says nothing about the schema. (An address with `?…` at its end: write the second address out by hand.) If the number is lower: back to B6.

**Nothing else tells you.** The new release starts on every schema from `min` upwards and says it is ready. [Mac] M12 as released needs schema 82: on 71, 72, 78 and 81 its worker ended and its API said 503. But a later release can have a lower `min` again:
an earlier build (`af908ec1`) started on 78 with 79 and 80 missing, ready, no warning. Then single operator commands fail weeks later. So look always. A follow-up will report it (M12-20-F1); until then this step is the only check.

**B8. The worker, then the API.** [Mac: one copy of each, not a rolling deployment] Start the new worker first, then the new API copies one after the other. Stop an old copy only when a new one is ready.

**A release with M16-08f part F2 (messages of an automation about a lead): workers first, and no old worker left.** Start the new workers, then stop EVERY old worker, and only then start the first new API copy. An old worker cannot run a lead message: it fails and is tried again until a new worker takes it, or it ends in the dead letters (nothing is sent twice, nothing silently). An old API cannot publish one. (`05f` §47, release order.)

```
NODE_ENV=production npm run start:worker
NODE_ENV=production npm run start:api
```

Both with all settings of step 3 in their environment. The API needs `CRM_HTTP_HOST` and `CRM_HTTP_PORT`; the load balancer and the `curl` below ask that port.

- Worker: you must see `worker.started` in the log; its `pool` field names the pools of that copy and `reason_code` says `scheduler_here` in exactly one deployment (the one with b). `worker.schema_not_usable` with exit code 1: the schema is below `min`. Back to B7. No work is lost, it waits.
- API: `curl -s http://<copy>:<CRM_HTTP_PORT>/readyz` must say `{"status":"ready"}`. 503 `schema_out_of_range`: back to B7. 503 `database_unavailable`: address, password or
  encryption of the database. No answer at all: the process ended; the last log line names the missing setting.

**B9. The load balancer asks `/readyz`, never `/livez`.** [Mac for the answers, never with a load balancer] `/livez` only says that the process is there. On a schema that is
too old it answers 200, and such a copy **even takes requests**: [Mac] it accepted the request for a sign-in code. Only the check on `/readyz` keeps
clinics away from it. You must see each new copy as healthy, and none that says 503 gets traffic. `/livez` is only for "restart this process when it hangs".

**B10. Every old copy must be gone. Only then raise `CRM_SIGNUP_DAILY_CAP`.** [never] List the running copies (API **and** worker): all must have the commit of step 1. Old copies left over are not a
fault for daily work, but B11, sandboxes and moves need them gone. An old copy that does not end: it finishes its requests for up to 25 seconds, then stop it.

**B11. The two one-time commands of M12.** [Mac] Once, after B10, when the new worker has started. Always the dry run first; read it, then the same with `--yes`.

```
npm run ops:clear-erased-messages -- --operator <you> --ticket <OPS-1234>
npm run ops:clear-erased-messages -- --operator <you> --ticket <OPS-1234> --yes
node tools/ops/backfill-role-templates.ts --operator <you> --ticket <OPS-1234>
node tools/ops/backfill-role-templates.ts --operator <you> --ticket <OPS-1234> --yes
```

The first clears the raw WhatsApp messages of people who were erased earlier (`docs/status/PROJECT_STATUS.md`). It must run with the real erasure key: with a wrong key it
finds nobody and says 0. In the rehearsal there was nobody to clear, so it only showed that the command runs. The second gives older clinics the role "Partner program"
(`docs/runbooks/partner-sandbox.md`, section 6). A clinic in maintenance is skipped and named: repeat the command when it is open again. Exit code 3: some clinics
failed; run the same command again. Both can be repeated.

**B11a. The right `tracking.manage` for older businesses (M16-07).** [never] Once, after B10, when the new worker has started: the worker gives each Tenant admin
role the new right first, and until then a Tenant admin cannot give or take away a role that holds it. Run the same backfill as in B11 (dry run, read it, then `--yes`;
with B11 one run does both). It adds `tracking.manage` to the roles "Marketing" and "Clinic admin" of every older business. A "Clinic admin" that already got
`roles.assign` and `forms.submit` (M10-20) gains `tracking.manage` too. The dry run names the roles it leaves alone ("differs from the template: NOT changed"): a
role a person changed, or one whose right someone switched off by hand. Do not change those yourself; tell the business. Today no screen or route adds this
right to a role (`/v1/roles/{id}/field-visibility` takes only the field tiers and emergency access), so in such a business only its Tenant admin manages tracking
until that exists. Exit code 3 and maintenance: as in B11.
Before `--yes`, look at the API keys the dry run counts per role ("N people, M API keys would gain ..."): with the business, check each such key under API clients
(the screen of `service_clients.manage`); a key that should not manage tracking gets another role first, then run the dry run again.
After a restore or a move of a business that brought back roles from before this release, run the backfill again for it (dry run first): it is safe to repeat.

**B11b. The rights `ad_results.view` and `ad_results.manage` for older businesses (M16-12b).** [never] Once, after B10, when the new worker has started: the worker
gives each Tenant admin role the two new rights first. Run the same backfill as in B11 and B11a (dry run, read it, then `--yes`; one run does all of them). It adds
both rights to the roles "Marketing" and "Clinic admin" of every older business, as a new last wave: a role that got the earlier waves gains these too. The dry run
names the roles it leaves alone ("differs from the template: NOT changed"); do not change those yourself, tell the business. Both rights count only for the
whole business: a person whose role is given at one Location only gains nothing from them (no screen, no route); give the role for the whole business if they
should run ad results. Before `--yes`, look at the API keys
the dry run counts per role: a key that should not connect ad platforms or change what is sent to them gets another role first. The notices about ad results now
go to the holders of `ad_results.manage` (before: `integrations.manage`). Until the worker's first hourly run (which gives it to the
Tenant admin) or this backfill, nobody holds it: a notice then still makes its admin Task, but no e-mail goes. Run this step soon
after B10. Exit code 3 and maintenance: as in
B11. After a restore or a move that brought back older roles, run it again for that business (dry run first).

**B12. Watch for one hour.** [never] Sign in once, read one clinic's calendar, look for `work.item_never_saved`, `work.poll_failed` and `work.outcome_not_saved`
(`docs/runbooks/work-queue.md`). After a start many small jobs are due at once, and an export can wait behind them: [Mac] with 2,000 made-up clinics it was still waiting after
two minutes. That is slow, not broken (follow-up M12-24-F1).

---

# Secret orphans and other deployments (M15)

**One AWS account per environment** (production, recovery tests, development). The deployment tag and the file prefix are the second
fence, not the first: they keep a restored copy that by mistake runs in production's account from touching production's secrets and files.

What the code does:
- A restored copy (its own `CRM_DEPLOYMENT_ID`) does not read, change, list or remove a secret tagged with production's id: such a
  secret answers like an unknown one. Reading is refused too, on purpose: no restore step needs a copy to use production's live
  credentials (it would send real messages to customers), and a recovery of production keeps production's id. The offboarding's
  `removeAllOf` takes only secrets with both the tenant's and its own deployment's tag.
- Files: every name starts with `<deployment>/`, so a copy pointed at production's bucket lists, reads and removes only under its own
  prefix. It can neither remove nor read production's files.
- A secret that exists with another deployment's or another business's tag answers `secret_of_other_deployment` /
  `secret_of_other_business`, never "not found": a step that would clear its row on "not found" (a webhook key, an offboarding, a
  removed connection) stops, keeps the row and shows the code (work item `last_error_code`, the command's message).
- **The start check.** The API, the worker and the operations commands (offboard-tenant, restore-tenant, move-connections,
  secret-orphans) read the deployment tag of secrets in use, businesses and references in a fixed order, at most 50 and 10 seconds.
  They go on past removed and odd ones until one of ours is found or 3 of another deployment are. One of ours anywhere: start. They
  refuse to start, naming `CRM_DEPLOYMENT_ID`, only when the check finished, at least 3 were found and none is ours. The files carry the
  same id in their names, so this refusal covers them too. Fewer than 3 others, or cut off by the time limit: start and alarm
  (`secrets.deployment_unconfirmed`, with the count); ours beside others: start and alarm (`secrets.deployment_mixed`). Starting is
  safe there: a secret of another deployment answers its own code, so no row is cleared for it.
- With the IAM condition on `crm:deployment` (below), AWS answers a secret of another deployment with AccessDenied before our tag check
  can see it. That counts as "the store did not answer" (`unavailable`): the start check skips it and the program starts; reads and
  removals of it fail and keep their rows, as for any store failure.
- **A damaged tag that stops an offboarding** (or a webhook-key sweep, a removed connection): the step stops with
  `secret_of_other_deployment` (or `secret_of_other_business`), the row stays. Look at the secret in the AWS console of this account:
  `aws secretsmanager describe-secret --secret-id <reference>` (the reference is in the row; never print the value).
  - Its tags are wrong but it is this deployment's and this business's (made here, the row names it, the tenant tag is the business):
    set them again, `aws secretsmanager tag-resource --secret-id <reference> --tags Key=crm:deployment,Value=<CRM_DEPLOYMENT_ID>`
    (and `Key=crm:tenant,Value=<tenant uuid>` when that one is wrong). Write it in the ticket. Run the step again.
  - It really is another deployment's (production's, seen from a copy): do not touch it. In the copy, the business is ended without
    it; ask the developers to clear that row's reference by hand, with the ticket. Never re-tag a secret to make a step pass.
- **A restored copy gets its own `CRM_DEPLOYMENT_ID` before its first start** (for example `crm-copy-<date>`), never production's.
  Then it cannot read, change or remove one of production's secrets or files: they carry production's id.
- The orphan command decides per secret: a secret is offered only when this database has an audit entry of the business, from the
  secret's making until a day after, of an action that makes or rotates a secret of that purpose (a connect, a reconnect, a key made
  or rotated: `SECRET_MADE_ACTIONS` in `src/app/secret-references.ts`), written by the business's own people or service clients.
  Logins, system rows and operator steps do not count: a restored copy writes those itself. Otherwise the secret is kept and counted
  apart ("kept: this database knows nothing of that day") and never deleted; the others go on. When in doubt, it keeps.
- **Deleting a kept secret by hand**, only after looking: find it in the AWS console (Secrets Manager, filter by the tags
  `crm:tenant` = the business and `crm:deployment` = this id; the command never prints names). Check that no row of the live database
  names it (ask the developers to search the seven reference columns) and that the business made no connection that day. Then delete
  it with a recovery window, never forced: `aws secretsmanager delete-secret --secret-id <name> --recovery-window-in-days 7`. Write the
  name's last 6 characters, the reason and your name in the ticket. `aws secretsmanager restore-secret --secret-id <name>` brings it
  back within the 7 days.

The IAM policy of the task roles (API, worker, operations host), [CHECK] in the AWS documentation before use:
- every `secretsmanager:*` action on `arn:aws:secretsmanager:<region>:<account>:secret:sec_*` only;
- `secretsmanager:CreateSecret` and `TagResource` with the condition `aws:RequestTag/crm:deployment` = the deployment id;
- `GetSecretValue`, `PutSecretValue`, `DescribeSecret` and **`DeleteSecret`** with the condition
  `secretsmanager:ResourceTag/crm:deployment` = the deployment id, so the store cannot delete another deployment's secret even with a
  defect in the code;
- `secretsmanager:RestoreSecret` for the operations host only;
- S3: `s3:*Object*`, `ListBucket`, `ListBucketVersions` and the multipart actions on `<bucket>/<deployment>/*` (and the `s3:prefix`
  condition `<deployment>/` on the listings).

**The alarm** `reason_code = secret_orphans_found` (event `secrets.orphans_found`, warn, with `tenant_id` and `count`): the worker
counted secrets of that business, older than 6 hours, that no row names. It never deletes anything. Usually a connect whose answer came
late (AWS made the secret after our deadline), or a process that stopped in between. Nothing is urgent: such a secret is used by nobody.
1. Wait until the count has been there for 7 days (a connect that is still going on finishes long before).
2. On the operations host: `npm run ops:secret-orphans -- --tenant <uuid> --operator <handle> --ticket <ref>` lists them (reference,
   purpose, day). Look: a purpose you do not know is never removed by the command; ask the developers.
3. `... --delete <count>` with the number the list showed. They are deleted with a recovery window of 7 days
   (`aws secretsmanager restore-secret --secret-id <reference>` brings one back). Two audit entries: what is planned, and after it
   what was really deleted (also when it stopped half way; the command then says how many of how many).

**The alarm** `reason_code = secret_reference_unknown` (event `secrets.orphans_unknown_column`): the database has a column of secret
references that the running version does not know, so it counted nothing. During a rolling deployment or after a rollback this is
expected and ends with the newest version. If it stays: a developer adds the column to `src/app/secret-references.ts`. The command
refuses in the same case and deletes nothing.

`secrets.orphan_sweep_arm_failed` (warn): the hourly check could not queue the day's count for that business; the next hour tries again.

---

# Note to partners

Needed only when partners already use a release older than M12. If the first deployment is M12 or later, there is nobody to tell, and no older clinic for B11.
After that upgrade it is not needed again until a release changes the cursor.

> On <date> between <time> and <time> we install a new version. Nothing changes in your keys or addresses.
> 1. Your saved cursor for `GET /v1/changes` will be refused **once** with **410 `cursor_expired`**. That is expected. Do your first load again, as the guide "Syncing with the change feed" describes, and go on with the new cursor.
> 2. **During** the installation the same call can answer **400** for a new cursor, because an older copy of our service answered. Do not throw the cursor away and do not start again: keep it, wait a few minutes, send it again.
> Everybody who follows the guide has to do nothing by hand.

Where it comes from: the 410 was seen [Mac]; the 400 was read in the code of M11, not tried [code]. Webhooks are not a replacement for the full read.

---

# Going back

**Going back means: the old code again, on the new schema.** The schema never goes back; there are no migrations downwards.

1. Is it allowed? The old release must accept the present schema. It accepts everything from its own `min` upwards.
2. **Schema 81 and a move of a clinic: the exception.** [code] A build of schema 81 copies the record of erased people when a clinic moves. Older code does not see those
   copied rows. **Once one clinic was moved and opened on that build, never go back below it:** a person who was erased could come back, without any message. As long as no clinic
   was moved, going back is possible. If you must go back all the same: first put every clinic that was moved in maintenance, and leave it so until the new build runs
   again (`docs/runbooks/restore-tenant.md`, section 1; M12-02f).
3. Start the old API and worker copies as in B8 and B9, then stop the new ones.
4. While the old code runs: make no sandbox and move no clinic (`docs/runbooks/partner-sandbox.md`, section 1). Webhooks to partners are not sent; that work waits [code]. Partners get 400 for their
   new cursors. They must keep them.

[Mac] M11 ran on schema 82 **before** the new release had written anything. [never] Going back **after** the new release had worked for a while was not tried.

**Going back below schema 91 (M16-11a):** the old code does not record a customer's yes or no to sharing results with ad platforms from a form or webhook, and nothing catches it up later. First ask: `select count(*) from inbound.form_field_map
where kind = 'ad_sharing'`. If the answer is not 0, choices ticked while the old code runs are lost: tell the businesses, or do not go back. The same holds for people merged or erased in that time: run those erasures again on the new code.

**Going back below schema 96 (M16-08f):** the old code makes leads without the mark of how the request came in, and nothing fills it later: such a lead gets no automatic answer. It also does not know the webhook mapping "submitted at" and dates those leads at their arrival. The same holds for old copies that still run during a release: start the new workers first, then the new API (step B8 says it). No message goes out by mistake in either case.

**Going back below schema 97 (M16-08d B6):** the old code does not read the click mark of a lead, so a condition "is there a click id" again answers by the lead's age (a click older than the lead can read "empty" after its id was deleted), and it makes admin Tasks without the link to their automation. The triggers keep setting the mark while old code runs, so nothing is lost: going forward again, the marks are right. Start the new workers first, then the new API (step B8). No message goes out by mistake.

**Loading the backup of B1 is the last way.** Everything the clinics did since then is lost, and messages that already went out are not known any more. Only with the owner's yes. Afterwards, before the API is
opened: `docs/runbooks/restore-tenant.md`, section 6 (a new id for every change feed; webhook keys). [never]
