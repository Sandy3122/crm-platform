# Runbook: restore or move a tenant (clinic) from its export (M11-12, M11-13, M11-18, M12-02a, M12-02b; PADR-021, PADR-058 D)

A restore puts lost records of a clinic back from its own export. A move loads the export into a new, empty tenant.
Both are operator commands (`npm run ops:restore-tenant`), need a ticket, and only add records: a live record is never
changed or deleted. They send no message and start no automation (workflows are loaded, see step 2). That is also why **reminders are not set up again**.

## 1. Before you start

- **No real clinic is moved before M12-02f is done.** Until then the new tenant does not know whom the old clinic erased, and a later Unite
  poll, lead or import can bring such a person back.
- A finished export of the clinic (its id), the tenant id, your operator handle and the ticket (`OPS-1234`). Run on an
  operations host with the API's `CRM_DB_*` and file storage settings.
- Stop what caused the damage first. Then put the clinic in maintenance (for a move: both the old and the new tenant). A
  suspended old clinic is refused (`source_suspended`), because it still sends reminders: reactivate it, then start
  maintenance:

```
npm run ops:tenant-lifecycle -- start-maintenance --tenant <id> --reason <code> --operator <you> --ticket <OPS-1234> --confirm
```

## 2. Load the export

```
npm run ops:restore-tenant -- restore --tenant <id> --export <export id> --operator <you> --ticket <OPS-1234>
npm run ops:restore-tenant -- move --from <old id> --to <new id> --export <export id> --operator <you> --ticket <OPS-1234>
```

Without `--confirm` it checks everything and prints how many records it would load. Add `--confirm` to load.

- **A move closes the old clinic for good.** Before anything is written in the new tenant, the old one is marked as moved
  out: it can no longer be reopened or suspended, only offboarded, and its reminders and unsent messages for coming visits
  are ended. So the two tenants can never both send. If the run stops, nobody sends: run it again.
- **Give the new tenant's Location a name that no Location of the old clinic has** (`load_failed`, step 2), for example with "new" behind it.
- **The new tenant must be new and empty** (`target_not_new`): made for this move, put in maintenance once, never opened, no
  records, no WhatsApp or Meta connection, no published workflow and no person besides its first admin. If you see this, check `--to` first: it may be another clinic. Nothing was changed.
- The new tenant cannot be opened before the move says "Done" (`move_unfinished`): until then it holds only a part of the clinic.
- If the run stops after the old clinic was marked, the command says that the old clinic is closed. Two ways out: run the same
  move again until it says "Done", or cancel the move (step 5).
- The command prints the ids of the coming visits whose reminder or message it ended. Give this list to the clinic together with
  the call list. To see it again, run the same move or, after a cancel, the same `cancel-move` again.
- `work_in_flight`: a worker still held a message or reminder of the old clinic. Run the same command again after a few
  minutes; when a worker died, after about 20 minutes. The clock of the machine you work on must be right.
- `Refused (<code>)`: the code says what to fix. Records may already be loaded; run the same command again.
- `waited_too_long`: another command was working on this clinic, or the database was slow. Nothing of the step that waited was
  written; earlier steps may already be done (for a move: the old clinic may already be closed). Run the same command again. If it happens twice and nobody else is working on this clinic, ask a developer.
- Each line of the output counts the records: `loaded`, `already there` (from before this run), `left out` (something in the clinic stands against
  it: a permission of a role that was there, a name another record has) and `missing a reference`.
- **A list of roles with permissions the export gives them and they do not have here:** nothing was added, so nobody got more access. Before you
  reopen, go through each role with the clinic's administrator and add only what is really missing. A permission the clinic took away after the
  export is not on the list when the role was still there. The `CHECK` list holds role ids and
  permission codes. The names of these roles come at the very end, under `ON YOUR SCREEN ONLY, NOT FOR THE TICKET`: do not copy that part.
- The output also names what is never restored (people are invited again, connections connected again) and role
  assignments an administrator must review.
- **Workflows** come back with the state they had. Runs that were waiting do not go on. Each list that begins with `CHECK` needs a person.
  Copy the `CHECK` lists into the ticket: they hold ids, codes and times, never a name. Leave out the last part of the
  output, `ON YOUR SCREEN ONLY, NOT FOR THE TICKET`. The same command run again prints them again.
  - runs that were ended: record, workflow, step and when that step was due. What comes after that step (a reminder, a recall in some
    months, a follow-up Task) will not happen by itself. **The clinic goes through this whole list before you reopen** (step 4), `ALREADY DUE`
    and `due time not known` first, and does by hand, or notes for later, what is still needed.
    `record not restored`: the visit, contact, Lead or Task itself did not come back; find out why first;
  - workflows with a step for a role that is not there: open each one and choose the role again;
  - standard messages that were loaded switched off: check their Locations, then switch them on;
  - standard messages that are on but have no approved template: they send nothing until it is there. After a move that is every message that is on;
  - Tasks that were already overdue at the load: they stay overdue, but no alert and no workflow starts for them here. An alert
    may already have gone out before (in a move: in the old clinic). Somebody looks at each one.
    A Task that falls due after the load raises its alert as usual, once the clinic is open.
- **After a restore in place, WhatsApp templates that were put back are blocked until a template sync has run.** The export can be older than
  Meta's last decision. The sync runs by itself within about an hour after the reopening. Until the template list in the WhatsApp settings shows
  a new sync time and "approved", messages with that template do not go out: check it, and call patients whose reminder was due in that time.
- After a move the clinic has **no WhatsApp templates** until its number is connected again. Then it sets the purpose of each template;
  until that is done, messages with that template are not sent.
- **Messages and threads** come back as history: nothing is sent and the 24-hour WhatsApp window is closed after a move. More `CHECK` lists:
  - messages that were still waiting: they were NOT sent and will not be. The clinic tells the patient another way if it still matters;
  - messages with an unknown outcome: they may have arrived. Never sent again from here; ask the patient if it matters;
  - senders with a STOP in the export and none here: the STOP was kept. Nothing to do, unless the patient says they want messages again.
  Pictures and voice notes are not in an export: those messages come back without a text.
- After a move the old WhatsApp number stays as a removed connection that only holds the history. Connect the number again as a new one. Whoever
  said STOP on the old number still gets no marketing.
- **Forms and lead history** come back as history too: no form entry is processed, no stage changes. More `CHECK` lists:
  - leads with an unknown first source: the export is older than format 4 and did not hold it. Reports by source count them as unknown;
  - leads whose named source is not here: only its category is kept. Choose the source again if the report needs it;
  - bulk stage changes and inactivity changes that were still running: they are cancelled. Start a new one if it still matters.
- `contact_merge_requests held for an administrator`: a newer proposal about the same contact is open here and stays. Decide it, then run the same command again.
- The **website form during a move**: from the moment the move closes the old clinic until the new clinic is opened, the form takes nothing. The visitor
  sees "not sent" (never "received"), so tell the clinic to show its phone number for that time. From the opening on the form goes on by itself in the new clinic,
  with the same key. After `cancel-move` the old clinic takes entries again. Ordinary maintenance is different: entries are accepted and wait for the reopening.
- After a move **connect the Facebook Page again**: the field maps of its lead forms are copied by the connect. Check them once.
- After a restore in place that lost the store of incoming entries, the lead sweep brings the Meta leads of the last 48 hours a second time. One whose
  Lead came back is recognised by its Meta id and makes no second Lead. A lead that came after the export is a new Lead again: that is right, its first one is lost.
- **Entries left behind** (`entries_left_behind`): website form entries and Meta leads that the other tenant of a move received and this one does not have.
  They do not come over by themselves. The command prints each one with its id, its time and whether it was processed there. It asks three times:
  1. `move`: what the old clinic received or processed after its export, or still holds. Best: do not accept. Reopen the old clinic, let it process them, start the
     maintenance again, make a new export and move with that. Otherwise add `--accept-waiting-left-behind`; `Done` prints the list once more.
  2. the first `end-maintenance` of the new clinic (`ops:tenant-lifecycle`; the dry run prints the list too): also what came in since. Bring them over by hand
     first, then add `--accept-entries-left-behind`.
  3. `cancel-move`: what the new tenant holds and never processed. It is lost with that tenant. Bring it over, then add `--accept-waiting-left-behind`.
  By hand: "processed there" means it is a Lead in that tenant; people who may sign in there still read it during maintenance: sort the Leads by date, and make the
  same Lead in the other clinic (search the phone number first). "NOT processed": a Meta lead is in the Leads Centre of the clinic's Facebook Page for 90 days: take
  it from there. A website entry that was not processed can only be processed by its own tenant (point 1), or ask a developer before the tenant is deleted.
  The list can name one too many: an entry processed while the export was being written may be in it. Search before you make it.
  WhatsApp messages are not in this list: those not processed at the export are in "Received but not yet processed" below.
- **Received but not yet processed.** Every run prints how many messages and leads the clinic had received and not processed when the export was
  made. They are not in it, and one may be a STOP. A move refuses to load (`messages_waiting`) until you add `--accept-waiting-left-behind`.
  Better: let the old clinic process them first and make a new export. "Not known" means an older export that did not count them.
- **Erased people:** the run prints how many records it left out because their sender was erased. Together with the loaded ones they fit the export.
- `export_too_large`: more than 500,000 rows, or more than 400 MB of files. Do the dry run **before** you start the maintenance: it says this first. Use a host with about 3 GB of
  memory per million rows and 5 GB per 1,000 MB of files, and run
  `NODE_OPTIONS=--max-old-space-size=<MB> npm run ops:restore-tenant -- ... --max-rows <n> --max-mb <n>`. One file above about 530 MB cannot be
  loaded at all: ask a developer.
- `load_failed` with `23505` for `locations`, `tag_definitions` or `custom_field_definitions`: this tenant already has one with the same name or
  code, under another id. In a move it is mostly the Location the new tenant was made with. Make another new tenant whose Locations have
  names the old clinic does not use, and move into that one. The dry run says it too. Nothing was closed or loaded; the same goes for the
  two key codes below when they come at the start. Any other `load_failed` comes from a batch: rows may be loaded.
- `fingerprint_key_missing`: this clinic, or the old clinic of a move, erased people, and the host does not have the key that recognises their numbers
  (`CRM_ERASURE_FINGERPRINT_KEY`, the same as the API's). Set it and run the same command again. Never use another key.
- `fingerprint_key_wrong`: the key on this host is not the one that made this clinic's fingerprints. Nothing was loaded with it. Set the right key.
  An erasure from before the check existed (M12-04) looks the same. Those exist only in development and staging. There:
  1. Compare the key with the API's of the same environment. If it differs, set the API's key and run again.
  2. If it is the same, the clinic has an erasure without a check. It cannot be repaired: use another test clinic, or build the test
     database again (`npm run setup:dev` on an empty database).
  3. In production, stop and ask a developer. Load nothing.
  **Never add a check row by hand**, in any environment: it would say that a key was proven when nobody proved it, and erased people would come back.
- People erased before fingerprints existed are known only by their contact id, not by their number: a thread without a contact can come back. Check by hand
  when the clinic had such erasures.
- `this export does not hold`: the export was made before the system exported these. Nothing of them was loaded.

## 2b. Read Unite once (patient safety: do not skip)

The export is older than Unite. A visit that was cancelled or moved in Unite since then is back in its old state, and the normal
sync stands still in maintenance. So after the last load, and before the call list, run:

```
npm run ops:restore-tenant -- read-unite --tenant <id> --operator <you> --ticket <OPS-1234> --confirm
```

For a move `<id>` is the new tenant. Run it where the API's Unite host, secret store and erasure key settings are. Without
`--confirm` it only says which Locations can be read. It never writes to Unite, sends no message and starts no automation.

- It prints every visit it changed, by booking id: `new`, `changed`, `missing` (Unite no longer lists it) or another reason staff must
  look at. **No message goes out about these, and a `new` visit gets no automatic reminder.** Put the list in the ticket next to the
  call list of step 3, which was printed earlier and can still show the old times. The clinic checks each one and calls where needed.
- `PATIENT MAY NOT KNOW` is printed for every visit where we have no proof that a message about this very cancellation left. Call these first.
- `Skipped`: the clinic does not use Unite. `not connected`: its visits came from Unite, but it is not connected now:
  the clinic compares its coming visits with Unite **by hand**. After a move (from M12-02e on), connect Unite in the new tenant, run the same move again (it
  loads the links between visits and Unite), then run this command.
- `NOT DONE` for a Location: nothing was changed there. Fix the reason it prints and run the command again. If it stays, reopen only
  when the clinic has compared **every** coming visit of that Location with Unite by hand. The command prints per Location what happens after
  the reopening: see "Reopened without a complete read" below.
  - `write_open`: a change sent to Unite has no known result. That cannot be solved in maintenance: compare by hand.
  - `mass_absence`: too many visits were missing at once. Ask the clinic whether Unite is right before you do anything else.
  - `bookings_without_link`: run the restore (or the move) again until it says "Done".
- Exit code 3 means that not every Location was read. If the run stopped, run it again: it changes nothing twice and prints the whole list.
- A result counts only until the next restore, move run or reopening. After one of those, read again.
- `restore_unfinished`: a restore or move is running, or stopped before its end. Run the **same export** again until it says Done.
  Only when that is not possible (the export is gone or damaged, or another export was loaded instead), and nobody is still running it, give
  the stopped run up. The refusal prints its `--run`. Try it without `--confirm` first:
  `npm run ops:restore-tenant -- abandon-restore --tenant <id> --run <run> --operator <you> --ticket <OPS-1234> --confirm`.
  What it loaded stays, so load a good export after it if you have one. Then run `read-unite`: every earlier read no longer counts.
  The first load of a **move** cannot be given up: run the move again, or cancel it.
- It covers visits from 30 days ago to 365 days ahead. Visits later than that stay on the call list only.
- `fingerprint_key_missing` and `fingerprint_key_wrong`: as for the load (step 2), for this clinic or, after a move, the old one. Unite was not asked.
- After a move it recognises people who were erased in the old clinic only when this read sees their mobile. Until M12-02f is built, a
  later appointment, lead sweep or import can bring an erased person back in the new clinic: **no move of a real clinic before that.**

**Reopened without a complete read.** The first sync of such a Location corrects its visits, but **no message goes out about anything
it finds**, so no patient hears about a cancellation twice. That includes a real change made in Unite between the reopening and that
first sync: the patient is **not** told. Each kind of sync (near, recent, far, nightly) has its own first time, so this can take a day,
or longer while the connection is paused. Later changes are messaged as usual. So, an hour after the reopening and again on the next day, run

```
npm run ops:restore-tenant -- unite-changes --tenant <id> --operator <you> --ticket <OPS-1234>
```

and give the clinic the new lines (`after the reopening`). The clinic also sees each of them in the app under Needs attention, "New booking" or "Changed booking found
after a restore"; a new visit has **no reminder** until M12-02c is built. If a Location is still not corrected after a day, the alert
`unite.quiet_after_restore` comes: look at its connection. It works at any time and changes nothing. A Location that is switched off or not
connected gets no sync at all: the clinic compares its visits by hand.

## 3. The call list (patient safety: do not skip)

The confirmed run prints a warning and a call list: **every** booking of the clinic that is still to come, by booking id
and start time (UTC). Setting reminders up again is not built, so:

- a booking marked `PUT BACK` was restored by this run and gets **no automatic reminder**;
- a booking without the mark may have a working reminder, or may have been put back by an earlier run. The tool cannot
  tell, so it lists too many rather than leave a patient out. Check these as well.

There is no limit on how far ahead the list goes, and its last line repeats the total, so you can see that nothing was
cut off.

1. Copy the whole list into the ticket. It holds no names or numbers.
2. Before maintenance ends, give it to the clinic's manager. `PUT BACK` bookings and the earliest visits first.
3. The clinic checks each booking against its diary (or Unite), because the export can be older than a change, and calls
   the patient where needed. A patient who gets a call and a reminder is fine; one who gets neither is not.
4. The clinic confirms in the ticket that every booking on the list was handled.

If the run stopped half way, or the list was lost, run the same command with `--confirm` again while the tenant is in
maintenance. It loads nothing twice and the list is complete again. The `PUT BACK` marks show only what the last run put
back, so after a second run treat **every** booking on the list as one without a reminder.

A reminder that fell due during maintenance can go out late or not at all: another reason to check the next day's visits
first.

## 4. Reopen

Reopen only after the clinic has checked its records, has gone through the call list and every `CHECK` list (step 2), and a staff member signed off in the ticket:

```
npm run ops:tenant-lifecycle -- end-maintenance --tenant <id> --reason <code> --operator <you> --ticket <OPS-1234> --confirm
```

Search, custom field filters and reports are rebuilt by the worker after maintenance ends.

After a move, start the offboarding of the old clinic (`docs/runbooks/offboard-tenant.md`) only when the new one is open
and the clinic has confirmed its records. It starts from maintenance; do not try to reopen the old clinic first.

## 5. Cancel a move

Possible only while the new tenant has never left maintenance since the move began (`target_opened` otherwise), and before
the offboarding of the old clinic has begun:

```
npm run ops:restore-tenant -- cancel-move --from <old id> --to <new id> --operator <you> --ticket <OPS-1234> --confirm
```

- The new tenant can then only be offboarded. To move the clinic later, make another new tenant.
- The old clinic stays in maintenance. **The reminders and unsent messages the move ended do not come back.** Until M12-02c
  is built, the clinic must check every coming visit by hand before you reopen it (step 4).
- The command prints the ids of those visits. A dry run, and running it again, print the same list.
- `wrong_way_round`: `--from` is always the old clinic, `--to` the new tenant. The command prints where both stand.
- `cancel_unfinished`: a cancel stopped half way. Finish it with `cancel-move`; do not make a new tenant.
- If the command stops half way, neither tenant can be opened. Run the same command again.
- Never clear the mark by SQL: the database cannot see whether the new tenant is still closed.

## 6. Restoring the database itself

After **any** restore of the whole database to an earlier point (a snapshot, a point in time or a logical backup), and before the
API is opened again, give every change feed a new id. Without this, partners silently miss changes; with it, each one is told to
read in full once:

```
npm run ops:renew-feed -- --all --operator <you> --ticket <OPS-1234> --confirm
```

A restore or move of one tenant (steps 1 to 5) does not need it.

From a logical backup:

A data-only restore of `platform.tenant` (`pg_restore --data-only`) needs `--disable-triggers`, run as a superuser. The insert guard
(migration 000073, made stricter by M12-08) refuses every tenant row that is not in state `provisioning`, so without it no
clinic in use loads.

**Webhook keys (M12-12b).** The database is older than the secret store after such a restore. A webhook key replaced or deleted since the
backup is named by the database but gone from the store, so its endpoint cannot be signed for: rotate the key of every webhook
endpoint and give the partners the new one. Secrets with the purpose `webhook_key` that no row of `platform.webhook_key` names were made
after the backup: remove them from the store.
