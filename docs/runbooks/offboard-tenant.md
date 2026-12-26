# Runbook: offboard a tenant (clinic) with the human gate (M11-14, PADR-031, PADR-097)

A clinic that leaves gets its data back and then deleted, in five steps. Each step is one operator command,
`npm run ops:offboard-tenant`, and each is refused until the step before it is recorded. Nothing here needs SQL.
Every command is a dry run (it only shows where the tenant stands) until you add `--confirm`.

## 1. Who may ask, and what you need

- The clinic's owner, in writing, through a support ticket (`OPS-1234`). Check the request against the contact in the
  operations register, never only against the ticket.
- The tenant id, your operator handle and the ticket. For step 3: the Membership id of the clinic admin who receives
  the export (they must hold export, every field-read right and the right to see conversations). Run on an operations host with the API's
  `CRM_DB_*`, file storage and secret store settings.
- **No clinic can be deleted in production before the production secret store (AWS) exists.** Without a store `delete` refuses with
  `secrets_unavailable`, the dry run too, before anything is removed (M12-06c). Steps 1 to 4 work without it.
- **`delete` must use the same secret store as the API and the worker.** With another one it finds nothing, prints 0 and ends as done, while
  the clinic's keys stay in the real store. Nothing warns about it: compare the settings before step 5.
- On a development machine (the store is a file): stop the API and the worker before `delete`, or run `delete` again afterwards. Two processes
  that write the file at the same moment can bring a removed key back, or lose a new key of **any** clinic in that file: a connection whose
  key is lost must be connected again. A build from before M12-06c cannot read the new entries of this file: after going back to one, connect again.

## 2. Before the first deploy with this release

The production secret store must exist, and the operations host must use the same one as the API and the worker; until then no clinic can be
deleted there (section 1). It stands in the pending table of `docs/status/PROJECT_STATUS.md`, row "First partner, public address for the API docs, production secret store".

Two roles, `crm_deleter` (deletes the clinic's rows) and `crm_identity_remover` (M12-09, removes the sign-ins nobody uses any more),
are made by the role bootstrap (`npm run db:bootstrap`; `npm run setup:dev` in development), never by a migration. In every
environment the bootstrap runs before `migrate`: the migration stops with "role crm_deleter is missing" or "role
crm_identity_remover is missing" otherwise, and nothing is changed.

- In production the bootstrap needs `NODE_ENV=production`, `ROOT_DATABASE_URL`, `CRM_DB_NAME`, both passwords below and `CRM_DB_OWNER_PASSWORD` (the owner's own, see `deploy-release.md`). It stops before it changes anything when one is
  missing or a password stands in this repository, and names the setting (M12-29).
  Use `NODE_ENV=production` for every real database, also through a tunnel: a tunnel looks like your own machine, and nothing else protects you there.
- `crm_deleter` gets its password like the other roles (`CRM_DB_PASSWORD`).
- `crm_identity_remover` has a password of its own, `CRM_DB_IDENTITY_REMOVER_PASSWORD`, different from `CRM_DB_PASSWORD`. Give that
  variable to the bootstrap and to the operations host for `delete` and `identities`, and never to the API or the workers. In production
  the bootstrap stops without it, and both commands refuse (`identity_remover_unavailable`) before anything is changed.

## 3. The five steps

```
npm run ops:offboard-tenant -- status  --tenant <id>
npm run ops:offboard-tenant -- request --tenant <id> --operator <you> --ticket <OPS-1234> --confirm
npm run ops:offboard-tenant -- freeze  --tenant <id> --operator <you> --ticket <OPS-1234> --confirm
npm run ops:offboard-tenant -- export  --tenant <id> --admin <membership id> --operator <you> --ticket <OPS-1234> --confirm
npm run ops:offboard-tenant -- confirm --tenant <id> --sha256 <hex> --operator <you> --ticket <OPS-1234> --confirm
npm run ops:offboard-tenant -- delete  --tenant <id> --operator <you> --ticket <OPS-1234>
    # prints what will be lost; nothing is deleted. Read step 5, get the clinic's written yes, and only then:
npm run ops:offboard-tenant -- delete  --tenant <id> --operator <you> --ticket <OPS-1234> --accept-data-not-in-export <code,code,...> --confirm
```

1. **request**: records the verified request. A clinic that was moved to another tenant starts here from maintenance; do
   this only when the new tenant is open. `move_unfinished` (also at the freeze and the deletion): the new tenant does not hold
   the whole clinic yet, or was never opened. Finish the move and open the new tenant, or cancel the move. `move_cancelled`: a cancelled move is half done, run `cancel-move` again first
   (`docs/runbooks/restore-tenant.md`). Refused (`retention_hold`) while any retention hold is open: the hold's
   owner must release it first.
2. **freeze**: the tenant goes to `offboarding`. Service clients are disabled and every staff session except the
   admins' is ended. From now on admins can only read and download the export and sign out; everyone else is refused.
   Reminders, sends and automation stop (only the export work runs). A message a worker had already taken goes back and waits with the rest;
   only a call to WhatsApp that was already under way at that moment may still finish.
3. **export**: queues the full export for that admin. When the worker has written it, the admin downloads the files
   in the app (or `GET /v1/exports/{id}` and its files) and computes the SHA-256 of `manifest.json`.
   The export starts when no worker holds work of this clinic any more, so that it says truly which messages went out. Until then it stays `queued` and
   `status` prints `work_in_flight`: it looks again every minute. After a worker process died this takes usually about 20 minutes, at most about half an hour; then the export starts by itself. Longer than that: see `work_in_flight` in section 4.
   `changed_meanwhile`: work of this clinic ran while the export was written, so it was thrown away.
   If the export ended `failed`, run this step again: it queues a new one. While it is `queued` or `running` the step only repeats the
   same export. An export that stays `running` for ever holds this step up: see "An export that stays `running`" in section 4.
4. **confirm**: the admin sends you that checksum in the ticket. A different checksum is refused
   (`checksum_mismatch`) and recorded. A match starts the 30-day wait; the output shows the first day deletion is
   allowed. Every file of the export is read back first: `export_damaged` means one is missing or changed. Nothing was recorded. Run step 3
   again: it makes a new export, and the clinic downloads that one.
5. **delete**: before the final `--confirm`, open Gallabox and check the clinic's WhatsApp channels for webhooks of this platform that
   belong to no connection we know. If a worker process dies between Gallabox registering a webhook and us saving its id, that webhook
   stays at Gallabox with no record and no alert here. Remove it in the Gallabox screen by hand.

   The command is refused (`waiting_period`) before that day, again if a retention hold was placed meanwhile, if the
   receipt no longer matches the export (`checksum_mismatch`), and when the host has no file storage configured
   (`files_unavailable`): without it nobody could say whether files stay behind.
   - **The export is not complete.** It does not hold the notes of emergency accesses and the content of some messages (no messages when it is of format 1 or 2, no forms and lead history before format 4, no booking details, settings and access history before format 5, no set-up of connected systems, invoices and closed referral months before format 6), and this
     step deletes them for good. Pictures and voice notes come without their content, and so does the text of a pressed reply button. Messages
     and leads not processed yet at the export are not in it: the list says how many, and one may be a STOP. Run `delete` without `--confirm` first: it prints the list. The list is
     made for the export this clinic confirmed: an export from an older release holds less, so its list is longer. Send that list to the clinic
     in the ticket and wait for a written yes. Only then run it with `--accept-data-not-in-export <code,code,...> --confirm`
     and name **every** code of the list the clinic agreed to. One missing (`export_incomplete`) or one not on the list (`not_exported_unknown`) is
     refused and nothing is deleted. Never copy the codes from an earlier ticket. What was accepted is kept in the offboarding record. To continue
     a deletion that stopped half way you do not need the flag again, unless the list has grown since (a newer release):
     then it refuses until the clinic agreed to the new list too.

   It drops the tenant's queued work, disconnects WhatsApp (Gallabox webhook and
   secret), unsubscribes the Meta Pages and removes their tokens, removes the Unite credentials, removes the
   stored keys and tokens of WhatsApp and Meta setups that never finished, removes the signing keys of webhook endpoints, deletes the tenant's
   whole files folder and every row of the tenant except invoices, bundles, payments, holds and the offboarding record (PADR-097).
   Last, it asks the secret store to remove everything it still holds for the clinic, also a key that no row names any more. The command prints how
   many there were (`secrets that no row named`). More than zero is not an error: a request once died half way, and its key is gone now.
   The tenant row stays as a tombstone (`deleted`): its id is never used again and every request for it answers like
   an unknown tenant. Later webhooks for its Pages or numbers are parked.
   - **By hand:** a WhatsApp number on Meta Cloud (no adapter yet): its stored secret is removed, but remove the
     webhook in the Meta app yourself.
   - **Sign-ins of the clinic's people** (M12-09): right after the deletion the command removes every e-mail sign-in nothing else
     uses, with its address and second factors, and prints counts. It keeps the sign-in of anyone who belongs, or belonged, to
     another clinic, and of every operator. Two counts name who was kept and needs a word:
     - "Still known in another clinic": a member, or a former member, of another clinic. This count is right as it is and never
       reaches zero by running the command again.
     - "Busy now": a sign-in code that still runs, or an invite at that very moment. Run the command again after 15 minutes:
       `npm run ops:offboard-tenant -- identities --tenant <id> --operator <you> --ticket <OPS-1234> --confirm`.
       Without `--confirm` it only counts.
     A person who is removed and invited later gets a new sign-in and sets up their second factor again.
     For a clinic deleted before this version, run the same command once. Run `delete` and `identities` only after every older copy of the
     application has stopped: an older copy does not try again when a sign-in it is about to use is removed at that moment.
   - **What stays after the removal**, so that you can answer the clinic: keyed hashes of the address in the sign-in
     counters and in codes asked for an address we do not know (no readable address; cleared by the normal clean-up as they
     age out); the person's internal id in the events and the audit record; the database backups until they expire; and what the
     mail provider keeps about the messages it sent.

## 4. When something fails

- Exit 2 prints `Refused (<code>)`: nothing changed; fix the cause and run the same step again.
- `waited_too_long`: other work of this clinic (a request of its staff, a load) stayed open for more than a few seconds. This step was not recorded; what an
  earlier step did stays, and at step 5 what was already removed stays removed. Run the same command again in a minute.
- `export_damaged` at step 5: a file of the export the clinic confirmed is missing or changed on our side. Nothing was deleted. Run step 3 (`export`) again: it makes a
  new export, goes back to step 3 and clears the receipt and the wait. The clinic downloads the new export and confirms its checksum, and the full 30 days start
  again. The damaged export can no longer be downloaded and its files are removed. The step is refused (`out_of_order`) while the confirmed export is whole and once
  the deletion has begun, and (`files_unavailable`) on a host without the file storage. Find out why the file was damaged.
- Exit 1 prints `Failed (<kind>)` and step 5 may have stopped half way. Run `delete` again: it continues where it
  stopped and finishes with the same result. If an outside system fails (`outside_failed`), the command names it
  (`Stopped at: ...`): check that provider's status and run again; the tenant stays frozen meanwhile. `setup_requests` is
  not a provider: the secret store did not answer, or a setup finished or came in during the deletion. No row is
  deleted before its secret, so run it again. The same holds for `webhook_keys` (the signing keys of webhook endpoints).
- `secrets_unavailable`: this host has no secret store, so nobody could say whether a key of the clinic stays behind. Nothing was changed. Run the
  command on a host with the API's secret store settings.
- `Stopped at: secret_store`: the store did not answer when it was asked, at the very end, to remove everything of the clinic. The rows and files are
  gone, the clinic is not yet a tombstone. Check the store and run `delete` again.
- `late_secrets_left`: `delete` was run again on a clinic that is **deleted already**, and the store did not answer. The deletion itself is finished; only a key
  that came in late could still be in the store. Check the store and run `delete` again.
- **A key that reaches the store after that last call** is not seen by the run. It needs a request that hung since before the freeze, or a store whose list is
  a few minutes behind (AWS says up to five). **Run `delete` again** on the deleted clinic, ten minutes later or whenever in doubt (the log line
  `webhook.key_left_in_store` is a reason): it clears the store once more and prints how many there were. It changes nothing else but the sign-ins that were busy.
- **`work_in_flight` at step 3 for more than half an hour.** A worker that died gives its work up after the time that kind of work may take (3 minutes for a message, at
  most 10) and 15 minutes more. Longer means that a worker is alive and goes on with the same piece of work, or takes it again and again. Find it, as the database administrator (this only reads):
  `select id, kind, pool, attempt, claimed_by, claimed_at, lease_until from platform.work_item
  where tenant_id = '<tenant id>' and state = 'claimed' order by lease_until;`
  Give a developer the row (`kind`, `claimed_by`, how `attempt` and `lease_until` change after a minute); it holds no personal data. Do not change the table by hand and do not go on to step 4.
- `work_in_flight` at step 5: a worker still holds a piece of this clinic's work, for example the daily clearing of old raw messages of
  a moved clinic. Nothing is wrong: wait a few minutes and run the same command again.
- **`Stopped at: whatsapp` on every run, because the keys of the connection are gone.** The command cannot ask Gallabox to remove the
  webhook without them. First check that Gallabox itself is up. Then remove the webhook in the Gallabox screen by hand and add
  `--webhook-removed-by-hand <connection id>` to the `delete` command, once, with `--confirm`:
  `npm run ops:offboard-tenant -- delete --tenant <id> --operator <you> --ticket <OPS-1234> --webhook-removed-by-hand <connection id> --confirm`.
  The command prints the id when it stops (`Still connected: <connection id>`). It names one connection, is recorded with your name and ticket, and the deletion goes on. If the deletion stops later for another
  reason, run `delete` again without this option. `not_by_hand` means nothing was changed: the keys are still in the store, the store
  did not answer, or it is not a WhatsApp connection of this clinic with a webhook. A provider that only fails is not a reason.
- If the command ends with `Failed` after you used the option and never printed `Recorded: ...`, check whether the connection is still
  listed (`Still connected`). If it is not, it was released but the record may be missing: write it in the ticket yourself.
- The warnings `messaging.webhook_left_behind` and `leadads.unsubscribe_unconfirmed` (with a connection id) name a webhook or a Page
  subscription the platform could not take back: remove it in the Gallabox screen or in the Meta app.
- **An export that stays `running`.** Up to M12-22 an export whose retries were used up kept the state `running`, with its files. Since then
  such an export ends `failed` and its files go by themselves, so these rows can only come from before M12-22. Nothing was in production then:
  only development and test databases can hold one. Look once before the first clinic goes live, as the database administrator (the
  application's roles see one clinic at a time); this only reads and must return no row:
  `select e.tenant_id, e.id from platform.tenant_export e join platform.work_item w on w.tenant_id = e.tenant_id and w.ref_id = e.id
  and w.kind = 'tenant.export' where e.state in ('queued', 'running') and w.state not in ('ready', 'claimed');`
  If it returns a row, the database is an old development or test one: do not go live on it, set up a new, empty one. Nobody edits
  `platform.work_item` or `platform.tenant_export` by hand: the files would stay behind. A row found after go-live is a new defect: stop the
  offboarding of that clinic and report the two ids.
- There is no undo after step 5. Before step 5 there is no cancel command yet: ask engineering.
