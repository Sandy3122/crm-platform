# Runbook: restore or move a tenant (clinic) from its export (M11-12, M11-13, M11-18, M12-02a, M12-02b; PADR-021, PADR-058 D)

A restore puts lost records of a clinic back from its own export. A move loads the export into a new, empty tenant.
Both are operator commands (`npm run ops:restore-tenant`), need a ticket, and only add records: a live record is never
changed or deleted. They send no message and start no automation (workflows are loaded, see step 2). That is also why **reminders are not set up again**.

## 1. Before you start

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
- **After any run that stopped before "Done", check the custom roles by hand**, also when the next run says "Done". If the first run
  stopped after it had loaded the roles, the next one does not add their permissions and still counts them as already present.
  Before you reopen, compare every custom role's permissions with the export (or with the clinic's administrator) and add what is
  missing. If the export came from an older version of the system, ask a developer first: its data steps have the same gap. Needed until M12-02h is done.
- The output also names what is never restored (people are invited again, connections connected again) and role
  assignments an administrator must review.
- **Workflows** come back with the state they had. Runs that were waiting do not go on. Each list that begins with `CHECK` needs a person.
  Copy these lists into the ticket: they hold ids and times only, and the same command run again prints them again.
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
- After a move the clinic has **no WhatsApp templates** until its number is connected again (section 2c). A template without a purpose sends
  nothing until the clinic sets it.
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
  the clinic compares its coming visits with Unite **by hand**. After a move, first do step 1 of section 2c (connect Unite in the new tenant).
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
  What it loaded stays, so load a good export after it if you have one. Check the custom roles by hand (M12-02h, section 2):
  a run that stopped can leave them without permissions. Then run `read-unite`: every earlier read no longer counts.
  The first load of a **move** cannot be given up: run the move again, or cancel it.
- It covers visits from 30 days ago to 365 days ahead. Visits later than that stay on the call list only.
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

## 2c. After a move: Unite, the WhatsApp number and the Meta Page (M12-02e)

The new tenant is closed and has no staff yet, so an operator connects it with `npm run ops:move-connections`. Five steps, always with
`--from <old id> --to <new id> --operator <you> --ticket <OPS-1234>`. Without `--confirm` a step only checks and prints. Every step can be run again.
Exit code 3 means "not complete": do what the lines say and run it again. Run it where the API's settings are (secret store, public address, Meta app).

**Keys** go in through standard input with `--keys`, from a pipe or a file, never as an argument; a terminal is refused, because it would show them.
The header of `tools/ops/move-connections.ts` shows the format. If you used a file, delete it afterwards. The ids are those of the **old** clinic's
connections; the dry run prints them.

1. `connect-unite --keys --confirm`: makes the Unite connection in the new tenant. When it says `NOT bound: its visits are here without their
   links`, run the **same move** again and then this step again. The keys are stored but **not checked**: Unite has no call that only checks them.
   Then run `read-unite` (2b). If that says the credential was refused, run this step again with `--keys --new-keys`.
2. `prepare-keys --keys --confirm`: stores and checks the WhatsApp keys and the Page token of the new tenant. The old clinic keeps everything.
   Do this well before step 3.
3. `release-connections --confirm`: takes the number and the Page from the old clinic. **The gap starts: nobody receives what patients write.** Do it
   outside clinic hours, and only when you can do step 4 at once. It is refused while the new keys do not work. `--leave <id>` gives a connection up.
4. `connect-target --confirm`, **at once**: connects them, gives the number to the same Locations and sets each template's purpose as it was in the
   export. It prints when the gap began and ended, templates without a purpose, and leads that need a person.
5. Somebody looks for the messages of the gap: in the Gallabox inbox of that number between the two times. **Each STOP and each cancellation is handled
   by hand.** Write in the ticket who looked. Then `confirm-gap --confirm`.

- The new tenant cannot be opened before step 5 (`connection_gap_open`). This is a check in the program, not in the database: never open a tenant by SQL.
- **Open the new tenant within 48 hours of step 3.** The first sweep then brings the Meta leads of the gap. Later ones must be fetched from Meta by hand.
- `maybe a person who was erased`: such a lead has no Inquiry in the old clinic any more. The first sweep can bring that person back until M12-02f
  is built. Check the new leads after the opening and erase that person again.
- `provider_failed`: the old clinic keeps the number. Run the step again. `did not confirm` for a Page: it is released here, but Meta may still
  hold the subscription; remove the app from the Page at Meta if step 4 fails too.
- `Refused (busy)`: another run is using the keys, or one stopped a moment ago. Wait two minutes.
- `NOT touched` (a number on Meta Cloud): this tool cannot release it. Ask a developer.
- The clinic confirms its WhatsApp settings checklist again after the opening. It is not copied.

**Not verified with the providers** (their public documents do not say it, or we could not test it):
- That Gallabox shows the messages of the gap in its own inbox. If it does not, they are lost: the clinic tells its patients to call in that time,
  and goes through its coming visits by hand.
- That Gallabox does not send the messages of the gap later to the new address. If it does, they arrive as ordinary messages: nothing to do.
- That a Page token still works after the old clinic was disconnected. If step 4 says `the token was refused`, make a new one, then `prepare-keys`.
- How long Meta keeps leads for fetching. Do not wait: the 48 hours above are the platform's own limit.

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
maintenance. It loads nothing twice and the list is complete again. Check the custom roles by hand (section 2). The `PUT BACK` marks show only what the last run put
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
- **If the number or the Page was already released (section 2c, step 3), the old clinic has none.** First free what the new tenant holds:
  `npm run ops:move-connections -- release-connections --side target ...` (same `--from` and `--to`). Then open the old clinic, and its administrator
  connects the same number and Page again in the settings.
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
