# Runbook: restore or move a tenant (clinic) from its export (M11-12, M11-13, M11-18, M12-02a, M12-02b, M12-02c, M12-02d; PADR-021, PADR-058 D, PADR-100)

A restore puts lost records of a clinic back from its own export. A move loads the export into a new, empty tenant.
Both are operator commands (`npm run ops:restore-tenant`), need a ticket, and only add records: a live record is never
changed or deleted. They send no message and start no automation (workflows are loaded, see step 2). That is why reminders are set up again by a
step of their own, `set-up-reminders` (3), and why the clinic does not open before it.

## 1. Before you start

- **People the old clinic erased stay erased in the new one** (M12-02f). The move copies the record of them; the first opening checks it once more
  (`erasures_not_copied`, step 2). **Somebody asks to be erased while the move is under way:** neither clinic can
  do it, because both are in maintenance and the API refuses. Note the request in the ticket and erase the person in the **new** clinic right after its opening. Are they
  not there (known only in Unite)? Then the clinic's person who decides about erasures
  (`retention.manage`) keeps the request open and looks for the number once a day in the first week: Unite can bring them as a new patient, and that person erases them then.
- **A move, `read-unite` after it and the first opening: only when every running copy of the API and the workers has the build that needs database schema 81.** An
  older copy looks for erased people under the clinic's own key only, and misses the ones a move brought, without any error.
  Clinics moved and opened before schema 81 are not filled in later. There are none but test clinics in development.
- **Once a move was opened on that build, never roll the code back below it.** Old code does not see the copied rows, and erased people could come back without a word. If you
  must: first put every clinic that was moved in maintenance, and leave it there until the new build runs again.
- For a restore: a finished export of the clinic (its id). For a move the export is made in step 3 of the list below, not before. The tenant id, your operator handle and the ticket (`OPS-1234`). Run on an
  operations host with the API's `CRM_DB_*` and file storage settings.
- Stop what caused the damage first. Then put the clinic in maintenance (for a move: both the old and the new tenant). A
  suspended old clinic is refused (`source_suspended`), because it still sends reminders: reactivate it, then start
  maintenance:

```
npm run ops:tenant-lifecycle -- start-maintenance --tenant <id> --reason <code> --operator <you> --ticket <OPS-1234> --confirm
```

`start-maintenance` lets the requests that are open finish first, so whatever staff saved before it is really there. A request that stays open for more than a few seconds makes it
give up: `waited_too_long`, nothing changed. Run it again. It is safe to repeat, and staff can go on working meanwhile.

**Move no real clinic yet.** The two repairs it waited for are done: M12-06a-F1 (the second `move` of step 5 ends within the time limit) and M12-02f (erased people stay erased). Before the first real move: measure it in production (1a, the last points),
and for a clinic with partners' programs M12-02f-F1 must be merged first (until then section 4 has a step by hand).

**A move, in this order.** Each step names its section. Every command is first run without `--confirm`.

1. Get the new keys (WhatsApp, Page token, Unite) from the clinic, so that nobody waits for them later. Let the old clinic finish what it received:
   the dry run of `export-for-move` counts it once the clinic is closed, and what is not processed then is not in the export.
2. Maintenance for both clinics (above).
3. `export-for-move` (1a) for the old clinic, and wait until it says `Ready`. The clinic is closed meanwhile.
4. `move` (2) with that export. From here the old clinic is closed for good and its website form takes nothing.
5. Only for a clinic on Unite: `move-connections connect-unite`, the **same `move` again**, `connect-unite` again (2c, step 1). The second `move` brings the links of the visits, the
   doctor and visit type maps, the open Unite items and the changes that were on their way. Then, for every clinic, `read-unite` (2b).
6. `prepare-keys`, then outside clinic hours `release-connections` and at once `connect-target` (2c, steps 2 to 4). From the release on there are **48 hours** to open.
7. Somebody looks for the messages of the gap; `confirm-gap` (2c, step 5).
8. `end-maintenance` of the new clinic (4) as an early look, **without `--confirm`**. It is refused (`reminders_not_set_up`), and before that it names the website entries
   and Meta leads that do not come by themselves. Before step 7 is done it does not print them: every lead would look as if it had to be typed in.
9. `set-up-reminders` (3), last of all before the opening. The clinic goes through its call list and the `CHECK` lists (2).
10. `end-maintenance` with `--confirm`, at once.
11. After the opening: wait one hour for the first lead sweep, then run `check-leads` (2, "Entries left behind"). It names the leads marked `COMES BY ITSELF`
   that did not come. Enter those and the ones marked `BY HAND`. Run
   `unite-changes` (2b). The clinic confirms its WhatsApp settings checklist again.
12. Tell the partners' programs (4, "Partners' programs after a move").
13. When the clinic has confirmed its records: the offboarding of the old clinic (4).

## 1a. The export for a move

```
npm run ops:restore-tenant -- export-for-move --tenant <old id> --admin <membership id> --operator <you> --ticket <OPS-1234>
```

A move takes only an export that was asked for with this command **after** the old clinic was put in maintenance. Any other export is refused (`export_before_maintenance`): what staff
changed after it would be lost without a word, for example a visit that was moved or a STOP.

- `--admin` is a staff member of the old clinic who holds export, every field-read right and the right to see conversations, as for an offboarding. The export is made in that person's name.
  Where to find the id: `ops:create-tenant` printed it for the first administrator (`admin membership ...`, in the ticket of that day). For anybody else, an administrator reads it from the list of staff (`GET /v1/members`, field `id`)
  before the clinic is closed.
  Another person is refused (`not_export_admin`). When a right is taken away while the export is written, nothing is handed over (`permission_revoked`): run it again with another person.
- Without `--confirm` nothing is asked for: it prints what waits unprocessed and whether a worker still holds work. With `--confirm` the worker writes the export.
- **Run the same command again to see how far it is.** It never makes a second export while the first one is good. It asks for another one, with `--confirm`, only when the last one failed or a file of it is damaged.
- Refused with `erasure_unfinished`? Somebody was erased shortly before the clinic was closed, and the job that deletes the rest of their data has not run. It waits in maintenance and would never run after the move. The `move` refuses for the same reason. Look at the job,
  as the database administrator (it only reads, and shows no person):

  ```
  select state, attempt, last_error_code, not_before from platform.work_item
   where tenant_id = '<old id>' and kind = 'contact.erasure' and state <> 'done';
  ```

  - `dead` (or anything but `ready` and `claimed`): the job failed for good. Ask a developer; opening the clinic does not help.
  - `claimed`: a worker is on it. Wait, look again, and run this command again when the query shows no row. Still `claimed` after half an hour: that worker died; do as for `ready`.
  - `ready`: open the old clinic (the command stands below), wait until the query shows no row, start maintenance again, and run this command again. With `attempt` above 0 it has failed before and is tried again
    by itself after 30 seconds up to 1 hour, 10 times in all: wait for the next try (`not_before`).
  - To open the old clinic (without `--confirm` it only shows what would happen):

    ```
    npm run ops:tenant-lifecycle -- end-maintenance --tenant <old id> --reason <code> --operator <you> --ticket <OPS-1234> --confirm
    ```
  - **Opening the old clinic lets everything go that waited:** messages, reminders and partners' webhooks are sent. Agree the time with the clinic, and not at night.
- `Ready` prints the id for `--export`. Do not open the old clinic before the move: an export of an earlier maintenance is refused.
- **From `export-for-move` until the move says "Done", run no other operator command on the old clinic.** The move is not refused when `read-unite`, `set-up-reminders`, `clear-ip-allowlist`, `request-operator-access`,
  `clear-erased-messages`, `reset-second-factor`, `set-plan`, `record-bundle`, `renew-feed` or `tenant-lifecycle clinic-phone` wrote there, and leaves it behind. Its dry run and the move itself print a `CHECK` line with the command and its time. The line says when a new export is not needed. The plan, a bundle and the
  clinic phone are in no export: set them in the new clinic. What `read-unite` corrected, the new clinic's own `read-unite` (step 5) finds again.
  One exception: `set-up-reminders` after a cancelled move (5). The new clinic sets its own reminders up again; give it the same `--leave-out` ids.
  One limit: a **past** visit about 30 days old can keep its older state in the new clinic, because the read looks back 30 days only. Run both reads on the same day and it does not happen.
- **When the dry run of `move` prints a `CHECK` line without a note in brackets, stop there** and make a new export before you add `--confirm`: open the old clinic, close it again and run `export-for-move` (while it stays closed the command gives back the same export).
  After a confirmed move it costs more: cancel it (5), run `set-up-reminders` on the old clinic, because it does not open without that, open it, close it, export again, and use **another new tenant** for the next move.
- **How long a large clinic stays closed is not known for production yet.** First numbers, with made-up data on a developer's Mac (Apple M4 Pro, 2026-12-23), only for these commands:

  | Size | Export | `move` | The same `move` again |
  |---|---|---|---|
  | 110,000 rows (5,000 visits) | 2 seconds | 10 seconds | 7 seconds |
  | 499,400 rows (22,700 visits), near the limit of 500,000 | 7 seconds | about 2 minutes | about 1 minute |

  A real move has the steps between them too, and production was not measured. Measure it there before the first real move, and tell the clinic a time only after that.
- `work_in_flight`: a worker still held a message or a reminder when the clinic was closed. The export waits for it and looks again every minute; after a worker died, usually for about 20 minutes, at most for about half an hour.
  When it was an ordinary export of the clinic, up to 45 minutes.
- `changed_meanwhile`, `restored_meanwhile`: the clinic changed, or something was restored into it, while the export was waiting or being written. It is not used. Run the command again.
- The plan's daily number of exports counts this one, but never stops it.
- An export that has not started within 24 hours fails. Is the worker running? It must be of the same release as this command: update the worker first.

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
  the call list of step 3. To see it again, run the same move or, after a cancel, the same `cancel-move` again.
- `work_in_flight`: a worker still held a message or reminder of the old clinic. Run the same command again after a few
  minutes; when a worker died, usually after about 20 minutes, at most after about half an hour. The clock of the machine you work on must be right.
- `Refused (<code>)`: the code says what to fix. Records may already be loaded; run the same command again.
- `waited_too_long`: another command was working on this clinic, or the database was slow. Nothing of the step that waited was
  written; earlier steps may already be done (for a move: the old clinic may already be closed). Run the same command again. If it happens twice and nobody else is working on this clinic, ask a developer.
- `export_before_maintenance`: the export was not made with `export-for-move` in this maintenance of the old clinic (1a), or something was loaded into it since. Nothing was loaded into the new one. If the old clinic was already marked as moved, cancel the move first.
- `export_running`: a worker still writes an export of the clinic you load into. A load beside it would put half of the loaded records into that export. Wait until the export has ended
  and run the same command again. If its worker died, that takes up to 45 minutes.
- `offboarding_started`, for a move: the offboarding of the old clinic was requested. It can only be offboarded now, not moved. The new tenant was not taken, unless the request
  came in while this very command ran. An offboarding request cannot be taken back with a command: ask a developer.
- Each line of the output counts the records: `loaded`, `already there` (from before this run), `left out` (something in the clinic stands against
  it: a permission of a role that was there, a name another record has) and `missing a reference`.
- **A list of roles with permissions the export gives them and they do not have here:** nothing was added, so nobody got more access. Before you
  reopen, go through each role with the clinic's administrator and add only what is really missing. A permission the clinic took away after the
  export is not on the list when the role was still there. The `CHECK` list holds role ids and
  permission codes. The names of these roles come at the very end, under `ON YOUR SCREEN ONLY, NOT FOR THE TICKET`: do not copy that part.
- The output also names what is never restored (people are invited again, connections connected again) and role
  assignments an administrator must review. A person who held the role "Partner program" is left without it and is on that list:
  the role is for programs, so do not give it to the person. Everything else is loaded as usual.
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
- After a move the clinic has **no WhatsApp templates** until its number is connected again (section 2c). A template without a purpose sends
  nothing until the clinic sets it.
- **Messages and threads** come back as history: nothing is sent and the 24-hour WhatsApp window is closed after a move. More `CHECK` lists:
  - messages that were still waiting: they were NOT sent and will not be. The clinic tells the patient another way if it still matters;
  - messages with an unknown outcome: they may have arrived. Never sent again from here; ask the patient if it matters;
  - senders with a STOP in the export and none here: the STOP was kept. Nothing to do, unless the patient says they want messages again.
  Pictures and voice notes are not in an export: those messages come back without a text.
- After a move the old WhatsApp number stays as a removed connection that only holds the history. The number is connected again as a new one (section 2c). Whoever
  said STOP on the old number still gets no marketing.
- **Forms and lead history** come back as history too: no form entry is processed, no stage changes. More `CHECK` lists:
  - leads with an unknown first source: the export is older than format 4 and did not hold it. Reports by source count them as unknown;
  - leads whose named source is not here: only its category is kept. Choose the source again if the report needs it;
  - bulk stage changes and inactivity changes that were still running: they are cancelled. Start a new one if it still matters.
- **Doctors, rooms, times and hours** come back with the visits. `CHECK` lists:
  - `restored visits whose time had been given to another visit`: the doctor, room or chair can have two visits at that time. The calendar does not show it, so the
    clinic must get this list. The visit cannot be given another time. **Call the patient first** and agree the new time; then cancel it and book it
    again at a free time. Tell the patient what may come: when the clinic has the cancellation message switched on, it goes out at once, and a
    confirmation and later reminders of the new time can follow. A workflow of the clinic can also make a "book again" Task: close it;
  - `coming visits whose doctor, room or time slot is missing or does not fit`: somebody else can be booked at that time. Check each one in the calendar before
    the clinic reopens, and book it again with its doctor where that is missing (call the patient first, as above);
  - `opening hours, working hours, ... NOT here`: something about that Location, doctor, room or service was changed after the export, or they do not fit. Compare with the clinic.
- **Unite.** A load never sends anything to Unite and never makes a connection. `CHECK` lists:
  - `changes to visits that were on their way to Unite`: they will **not** be sent, and nobody knows whether Unite has them. Compare each visit with Unite. It also stands in the
    clinic's attention list, and its reminder waits until staff close that item;
  - `open items of the Unite attention list and changes ... NOT here yet`: normal after the first `move`. After `connect-unite` and the same `move` again the line must be gone. If the clinic
    has left Unite, it stays: ask the patient about each of these visits. `set-up-reminders` puts them on its call list too;
  - `Unite connections that the clinic had and that are NOT here`: only after a loss in place. See "A lost Unite connection" below;
  - `Locations that were bound to a Unite clinic and are not bound here`: nothing is read from Unite for them until they are bound again. After a loss in place, the same steps;
  - `changes ... whose visit is not here`: nobody can see them in the program. Compare with Unite by hand.
- **A lost Unite connection** (restore in place only). The clinic does not open (`location_not_on_unite`), and its coming visits get no reminder and stand on the call
  list. **Never make a new connection in the settings instead**: it has another id, so nothing would tie the visits here to their appointments in Unite. The settings
  refuse it (`live_bookings_exist`) while a visit is still to come, but later it no longer does (see "Somebody made a new connection" below). Do this, still in the maintenance:
  1. Get the clinic's Unite keys. Write them into a file as for a move (2c), with the connection's id from the `CHECK` line.
  2. `npm run ops:move-connections -- connect-unite --from <id> --to <id> --operator <you> --ticket <OPS-1234> --keys --confirm < <keys file>`, with the **same clinic** twice.
     It makes the connection again under its old id, from the export that was restored. Then read what it says about each Location:
     - `bound`: every visit here is tied to Unite already (only the Location was lost; no keys are needed then), or it has no visit of the last 30 days and none ahead. Go on with
       step 3 all the same: it brings the older links, the maps and the open items.
     - `NOT bound: its visits are here without their links`: right so far. Bound now, Unite would bring these visits a second time. If step 4, after the second restore, still names
       the same visits, no restore ties them: go on as under "Still NOT bound" in 2c, step 1.
  3. The **same restore** again. It ties each visit to its appointment.
  4. Was it `NOT bound`? The command of step 2 again. It must say that the Location is bound.
  5. `read-unite` (2b), `set-up-reminders` (3), then the reopening.
  **Somebody made a new connection** after the reopening, when no visit was ahead: the past visits of the last 30 days are then in the calendar twice, at the same time with
  the same person. **No patient gets a message about them**, and Unite is not changed. One of the two follows Unite; the other stays as it was at the loss. Neither can be
  taken away in the program. Tell the clinic: visit and no-show numbers of those 30 days are too high, and corrections are made in Unite. New visits come once.
  `not made again: its Locations are on another connection now`: nothing to do for that one; do not type its keys.
  `not_restored`: no restore of this clinic's own export has finished in this maintenance; do that first. `NOT bound: another Location here has this Unite clinic`: somebody bound it elsewhere since; ask the
  clinic which Location is right. If the clinic has left Unite for good, skip all this and accept the Location at the reopening (section 4).
- **Invoices and closed months.** `closed months ... not those of the export`: the numbers here were kept, because the clinic may have paid by them. Tell the clinic which months.
  `invoices that are here without their visit`: they count in no report by visit.
- **An export of format 1 to 5** (made before M12-06b) holds none of the Unite items, unsent changes, maps, invoices or closed months, and **no `CHECK` line can name them**. Make a new
  export whenever the old clinic still exists.
- **An export of format 1 to 4** (made before M12-06a) holds no doctor, room or slot of a visit, no hours and no kinds of doctor or room. In a move every doctor or chair
  that has a kind stays behind too. So make a new export whenever the old clinic still exists. If there is none, two `CHECK` lines say what to do by hand:
  `doctors, rooms or chairs that are NOT here` (add each one again, and the hours) and `coming visits without a time slot` (give each one its doctor before the clinic takes
  bookings). Work through the call list first.
- **Settings:** what is live here always wins. What differs is a `CHECK` line, with ids only. Compare it with the clinic's administrator, who changes it in the settings.
  - The IP list and the places the operator may ask from: **an empty list means from anywhere**. A list that is not empty gets nothing added. A lost one comes back from the export
    without the entries the clinic took off after the export. Read its `CHECK` lines before the reopening:
    `NOT here`: entries added after the export are missing. Enter them again.
    `are back`: the clinic had taken off every entry of the export, and without them the list would be empty. Enter the entries of today first, then take these off.
    `EMPTY`, and the audit log says that it was emptied: it stays empty. Ask the clinic whether it wants that.
    `EMPTY`, and the export does not hold the list: the clinic made it after the export (or the export is of format 1 to 4). Enter it again with the clinic.
  - The sign-in rule: `NO sign-in rule here` means that the clinic had one and the export does not hold it. `not the one the clinic chose last` means that the export held an older one.
    The program never writes a rule from the audit log: the clinic chooses it again before the reopening.
  - These lines come from the audit log. If that was lost too, no line can come: open the three settings with the clinic and look.
  - A business setting whose value is outside the limits of today is not loaded and is listed. Look at the value that counts now.
  After a move the IP list of the old clinic counts from the first sign-in on. Saved views do not move: each person makes them again.
- **Campaign costs** (M16-16): like every row of the export, a cost the business deleted after the export comes back, while an amount typed again since stays as it is now; tell the clinic to remove again what should stay gone.
- **Emergency access and operator access** are `history, kept in the export and never loaded`. Nobody gets an old access back. Ask for a new one.
- `contact_merge_requests held for an administrator`: a newer proposal about the same contact is open here and stays. Decide it, then run the same command again.
- The **website form during a move**: from the moment the move closes the old clinic until the new clinic is opened, the form takes nothing. The visitor
  sees "not sent" (never "received"), so tell the clinic to show its phone number for that time. From the opening on the form goes on by itself in the new clinic,
  with the same key. After `cancel-move` the old clinic takes entries again. Ordinary maintenance is different: entries are accepted and wait for the reopening.
- After a move the Facebook Page is connected again in section 2c (`connect-target`); the field maps of its lead forms are copied by that. Check them once.
- After a restore in place that lost the store of incoming entries, the lead sweep brings the Meta leads of the last 48 hours a second time. One whose
  Lead came back is recognised by its Meta id and makes no second Lead. A lead that came after the export is a new Lead again: that is right, its first one is lost.
  It also starts the active "new lead" automations again, so staff can get a second task or notice for a person the old system already handled after the export. A Meta lead whose Lead came across with the export starts nothing.
- **Entries left behind** (`entries_left_behind`): website form entries and Meta leads that the other tenant of a move received and this one does not have.
  Each one is printed with its id, its time and whether it was processed there. Copy the list into the ticket. You are asked at three moments:
  1. `move`: what the old clinic received or processed after its export, or still holds. Best: do not accept. Reopen the old clinic, let it process them, start the
     maintenance again, run `export-for-move` again and move with that export. Otherwise add `--accept-waiting-left-behind`. Type nothing in yet; the list of point 2 decides.
  2. The first `end-maintenance` of the new clinic (`ops:tenant-lifecycle`; the dry run prints it too). **This is the one list**: each entry once, with what happens to it:
     - `COMES BY ITSELF`: a Meta lead that the first sweep after the opening brings. **Do not type it in before that sweep has run**: that makes a second Lead, and
       nothing can recognise it. The first sweep looks back 48 hours from the opening, also when it runs late or has to try again. An hour after the opening, check:
       `npm run ops:restore-tenant -- check-leads --tenant <new id> --operator <you> --ticket <OPS-1234>`. It names each of these leads that is not there, for example one
       that Meta no longer gives: enter it by hand. `NOT YET` means that the sweep of that Page has not succeeded: type nothing in, and run it again an hour later;
     - `maybe a person who was erased`: the first sweep leaves out a person whose number or e-mail is on record as erased, and brings every other lead. An erasure from
       before fingerprints existed is on record by its id only, so that person would come. The list cannot tell them apart: check the new Leads after the opening;
     - `BY HAND`: nothing brings it. The opening is refused until you add `--accept-entries-left-behind`. It is entered after the opening, because nobody can work in the
       new clinic before. A lead that comes by itself today can be `BY HAND` tomorrow: the 48 hours count from the opening.
  3. `cancel-move`: what the new tenant holds and never processed. Add `--accept-waiting-left-behind`. When the old clinic is open and its Page is connected again, the
     first sweep there brings the Meta leads of the last 48 hours. Older ones: by hand.
  **By hand, after the opening.** Website entries at once. A Meta lead, whatever the list says about it, only when the first sweep has run (`check-leads` no longer says
  `NOT YET`), and only when it is still not there: search the phone number first, always. Was the Page left out of the move (`--leave`, `--give-up`)? Then wait until the clinic's
  administrator has connected it, and one hour more: that first sweep looks back 48 hours too.
  "processed there" means it is a Lead in that tenant: people who may sign in there still read it during maintenance; sort the Leads by date. "NOT processed": a Meta lead
  is in the Leads Centre of the clinic's Facebook Page for 90 days. A website entry that was not processed can only be processed by its own tenant (point 1), or ask a
  developer before the tenant is deleted.
  The list can name one too many: an entry processed while the export was being written may be in it.
  WhatsApp messages are not in this list: those not processed at the export are in "Received but not yet processed" below, those of the gap are in section 2c, step 5.
- **Received but not yet processed.** Every run prints how many messages and leads the clinic had received and not processed when the export was
  made. They are not in it, and one may be a STOP. A move refuses to load (`messages_waiting`) until you add `--accept-waiting-left-behind`.
  Better: open the old clinic, let it process them, start the maintenance again and run `export-for-move` again. "Not known" means an older export that did not count them.
- **Erased people:** the run prints how many records it left out because their sender was erased. Together with the loaded ones they fit the export.
- `export_too_large`: more than 500,000 rows, or more than 400 MB of files. For a move, try it **before** you start the maintenance: the dry run of `move` with any export of that week says this first. If the size is fine, that dry run
  still ends in another refusal (`not_in_maintenance`, `source_live` or `export_before_maintenance`): that is expected. Use a host with about 3 GB of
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
- `source_erased_during_move` (a move): somebody was erased in the old clinic **after** their records were loaded here. Running the move again cannot take the
  records out and is refused every time. The only way: `cancel-move`, make a new tenant, put it in maintenance, and move into that one with the same export. The
  erased person stays out of it. Never open the first tenant.
- `erasures_not_copied` (the end of a `move`, `read-unite`, or the first `end-maintenance` of a new clinic): the old clinic erased somebody whom this tenant does not know.
  Nobody can skip this. `end-maintenance` prints the whole next command; `move` and `read-unite` only say what to do. Run the **same move again**, then `read-unite` and `set-up-reminders` again, then
  `end-maintenance`. If that move answers `source_erased_during_move`, that person's records are here: see the point above.
- `this export does not hold`: the export was made before the system exported these. Nothing of them was loaded.

## 2b. Read Unite once (patient safety: do not skip)

The export is older than Unite. A visit that was cancelled or moved in Unite since then is back in its old state, and the normal
sync stands still in maintenance. So after the last load, and before `set-up-reminders` (3), run:

```
npm run ops:restore-tenant -- read-unite --tenant <id> --operator <you> --ticket <OPS-1234> --confirm
```

For a move `<id>` is the new tenant. Run it where the API's Unite host, secret store and erasure key settings are. Without
`--confirm` it only says which Locations can be read. It never writes to Unite, sends no message and starts no automation.

- It prints every visit it changed, by booking id: `new`, `changed`, `missing` (Unite no longer lists it) or another reason staff must
  look at. **No message goes out about these. A `new` visit gets its reminder only through `set-up-reminders`.** Put the list in the ticket next to the
  call list of step 3. The clinic checks each one and calls where needed.
- `PATIENT MAY NOT KNOW` is printed for every visit where we have no proof that a message about this very cancellation left. Call these first.
- `Skipped`: the clinic does not use Unite. Run the command all the same: step 3 asks for it. `not connected`: its visits came from Unite, but it is not connected now:
  the clinic compares its coming visits with Unite **by hand**. After a move, first do step 1 of section 2c (connect Unite in the new tenant).
- `NOT DONE` for a Location: nothing was changed there. Fix the reason it prints and run the command again. If it stays, reopen only
  when the clinic has compared **every** coming visit of that Location with Unite by hand. The command prints per Location what happens after
  the reopening: see "Reopened without a complete read" below.
  - `write_open`: a change for Unite has no known result. The restore settles every such change that was open in the export and gives it to a person, also when the
    patient was erased since. This one was made after the export, so it cannot be solved in maintenance: compare by hand.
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
- After a move it recognises everybody whose phone number the old clinic has on record as erased; so do the later polls and the lead sweep. Somebody erased before fingerprints existed is
  known by the id only. `erasures_not_copied`: see step 2.

**Reopened without a complete read.** The first sync of such a Location corrects its visits, but **no message goes out about anything
it finds**, so no patient hears about a cancellation twice. That includes a real change made in Unite between the reopening and that
first sync: the patient is **not** told. Each kind of sync (near, recent, far, nightly) has its own first time, so this can take a day,
or longer while the connection is paused. Later changes are messaged as usual. So, an hour after the reopening and again on the next day, run

```
npm run ops:restore-tenant -- unite-changes --tenant <id> --operator <you> --ticket <OPS-1234>
```

and give the clinic the new lines (`after the reopening`). It works at any time and changes nothing. The clinic also sees in the app, under Needs attention, each changed
booking, and each new one for which at least one reminder could not be set up. A new visit found then gets its **reminder** like any other, but **no confirmation message**: only this list
names it. If the reminder later cannot be sent, the clinic gets a Task, as always.

If a Location is still not corrected after a day, the alert `unite.quiet_after_restore` comes, once: look at its connection. It comes too for a Location whose Unite connection
is switched off or gone while it still has visits from Unite ahead. That one gets no sync at all: connect it, or let the clinic compare its visits by hand. No alert
comes for a Location you opened with `--accept-not-on-unite`.

The system knows by an audit row that a load wrote visits into a Location. If that row is ever lost, it still sees it in the change feed, but only for **30 days** after the load.
After that, a Location that was never read syncs in the ordinary way: what its first sync finds is messaged to the patients, also a cancellation they were told of before the
restore. So do not leave a Location unread for weeks: connect it, or have its visits compared by hand.

## 2c. After a move: Unite, the WhatsApp number and the Meta Page (M12-02e)

The new tenant is closed and has no staff yet, so an operator connects it with `npm run ops:move-connections`. Five steps, always with
`--from <old id> --to <new id> --operator <you> --ticket <OPS-1234>`. Without `--confirm` a step only checks and prints. Every step can be run again.
Exit code 3 means "not complete": do what the lines say and run it again. Run it where the API's settings are (secret store, public address, Meta app).

**Keys** go in through standard input with `--keys`, from a pipe or a file, never as an argument; a terminal is refused, because it would show them.
The header of `tools/ops/move-connections.ts` shows the format. If you used a file, delete it afterwards. The ids are those of the **old** clinic's
connections; the dry run prints them.

1. `connect-unite --keys --confirm`: makes the Unite connection in the new tenant. When it says `NOT bound: its visits are here without their
   links`, run the **same move** again and then this step again. The keys are stored but **not checked**: Unite has no call that only checks them.
   Under each Location it prints the ids of visits:
   - `NOT bound`: these visits hold the Location back. **Still NOT bound** after the second move, with the same visits? Do not go round again: no move ties
     them. Go on without this Location: at the opening accept it with `--accept-not-on-unite <location id>`; its coming visits stand on the call list. When the
     last of the printed visits is over, the clinic binds the Location in its settings. Visits that staff book there meanwhile hold the settings back in the
     same way, until they are over too: so agree with the clinic that new visits of this Location are entered only in Unite; they come here once it is bound. Tell the clinic before that the printed
     visits come a second time then, without a message to a patient.
   - `bound`, with visits that `can come a second time`: one of the visit's people was erased, nobody is in it, or it got its link after the export. Give the
     list to the clinic.

   It reads the export that was loaded, so it works only after a move that said "Done" (`move_unfinished` before). `move_export_unknown`: run the same move again.
   `export_mismatch`: the files of that export are damaged; get them back, or go on without Unite as under "Still NOT bound". Without the files no visit can be tied to Unite. So a connection
   made in Settings brings **all** visits of the last 30 days a second time, without a message to a patient, and coming visits hold the binding back until they are over.

   Then run `read-unite` (2b). If that says the credential was refused, run this step again with `--keys --new-keys`.
2. `prepare-keys --keys --confirm`: stores and checks the WhatsApp keys and the Page token of the new tenant. The old clinic keeps everything.
   Do this well before step 3.
3. `release-connections --confirm`: takes the number and the Page from the old clinic. **The gap starts: nobody receives what patients write.** Do it
   outside clinic hours, and only when you can do step 4 at once. It is refused while the new keys do not work.
   **Run it also when the old clinic has no number and no Page:** it records that, and the new tenant cannot be opened without a record.
   `--give-up <id>`: takes this one from the old clinic too and connects it **nowhere**. Its patients reach nobody by it from then on, so tell the clinic.
4. `connect-target --confirm`, **at once**: connects them, gives the number to the same Locations and sets each template's purpose as it was in the
   export. It prints when the gap began and ended, templates without a purpose, and how many leads do not come by themselves. Type none of them in now.
5. Somebody looks for the messages of the gap: in the Gallabox inbox of that number between the two times. **Each STOP and each cancellation is handled
   by hand.** Write in the ticket who looked. Then `confirm-gap --confirm`.

- The new tenant opens for the first time only when one of these is recorded: step 5 was done; everything was given up by name; or step 3 found nothing to release.
  Otherwise: `connections_not_released` (nobody ran step 3) or `connection_gap_open`. This is a check in the program, not in the database: never open
  a tenant by SQL. A tenant opened without step 3 could never get the number, which would stay with the closed old clinic until its deletion.
- `given_up_still_connected`: something was given up, but the old clinic still has it. **Before the opening**, run step 3 again until it says released: once the
  new tenant is open, nothing can be released any more. If that never works, or the number is on Meta Cloud, name each one at the opening:
  `end-maintenance --accept-left-behind <id>`. It then stays with the closed old clinic until its offboarding, and nobody reads what arrives there.
- **Open the new tenant within 48 hours of step 3.** The first sweep then brings the Meta leads of the gap. Later ones must be fetched from Meta by hand.
  The 48 hours count from the **opening**, so only `end-maintenance` names the leads, each once with what happens to it (section 2, "Entries left behind"): do
  its dry run early. A lead made while no clinic had the Page, and too old for the sweep, is in no list, because nobody received it: it is only at Meta.
- `another clinic had a Page until ...`: a third clinic of this platform had the Page during the gap. The first sweep brings only leads made after that time,
  because the ones before may be the other clinic's. Get your clinic's leads of the gap from Meta by hand.
  `a Page was last held by another clinic that is itself being moved`: the same, but the time is when this tenant connected the Page.
- `... matches nothing` at `--accept-left-behind`: the id is mistyped, or that connection was released after all. Compare it with the ids of the refusal.
- `NOT released: the provider did not confirm`: the number is still the old clinic's here, but **it may already have lost its webhook, and then nobody
  receives its messages**. Run step 3 again until it says released. If you cancel the move instead, the old clinic must connect it again (section 5).
  `did not confirm` for a Page: it is released here, but Meta may still hold the subscription; remove the app from the Page at Meta if step 4 fails too.
- `Refused (busy)`: another run is using the keys, or one stopped a moment ago. Wait two minutes.
- `Refused (meta_cloud_number)`: this tool cannot release such a number. Give it up by name and the move goes on without it. The opening asks for it once more
  (`--accept-left-behind <id>`): it stays with the closed old clinic until its offboarding, and nobody reads what arrives there.
- The clinic confirms its WhatsApp settings checklist again after the opening. It is not copied.

**When it goes wrong in the gap** (you are alone, at night). While the gap lasts nobody receives the patients' messages, so do not wait for an answer:
decide by this list, write it in the ticket, and tell the clinic in the morning.

1. *The new keys are refused, or the provider does not answer* (step 4). Wait ten minutes and run step 4 again. Refused again: do you have other keys, or a
   person at the clinic who can make them now? Then `prepare-keys --keys` and step 4.
2. *Still not, or no other keys.* Go on without this one: `connect-target --leave <id> --confirm`. The rest is connected. Then step 5, open the new
   tenant (section 4), and the clinic's administrator connects the number or the Page in the settings when the keys are there. Until then the
   clinic tells its patients to call. Choose this in most cases: the clinic can work, and only this one channel is missing.
3. *`another tenant of this platform holds this number` (or Page).* Nothing you do here takes it back, and a cancel does not either: the old clinic could not
   connect it. Do 2, and write a ticket for the owner with both tenant ids: somebody must find out who really owns the number.
4. *Cancel the move* (section 5) only when the clinic cannot work in the new tenant at all, for example when its records are wrong there, and only while the new
   tenant was never opened. The number does **not** come back by itself: run `release-connections --side target`, open the old clinic, and
   its administrator connects the number and the Page again, with keys that work. With refused keys a cancel does not help.

After more than 48 hours the leads of the gap must also be fetched from Meta by hand, whichever way you chose.

**Not verified with the providers** (their public documents do not say it, or we could not test it):
- That Gallabox shows the messages of the gap in its own inbox. If it does not, they are lost: the clinic tells its patients to call in that time,
  and goes through its coming visits by hand.
- That Gallabox does not send the messages of the gap later to the new address. If it does, they arrive as ordinary messages: nothing to do.
- **Unknown before the first real move: two webhooks for the same events in one Gallabox account.** Gallabox's public documents (read 2026-12-24, `docs/status/GALLABOX-CONTRACT-FACTS.md` section 14) show several webhooks in
  one account and name no limit, but not what happens when two ask for the same events. If a new one replaced the old one, a change of the webhook address in the old clinic at the very moment of the release could
  push out the new clinic's webhook. Try it once with a test account. Until then, after step 4, look in Gallabox under Settings, Webhooks: the new clinic's webhook must be there and switched on, and none of the old clinic.
- That a Page token still works after the old clinic was disconnected. If step 4 says `the token was refused`, make a new one, then `prepare-keys`.
- How long Meta keeps leads for fetching. Do not wait: the 48 hours above are the platform's own limit.

## 3. Set the reminders up again, and the call list (patient safety: do not skip)

A load ends every waiting reminder. This step sets each one up again that is certain and still ahead, and prints a **call list** with a
reason for the rest. The clinic does not open without it (`reminders_not_set_up`). Do it last: after `read-unite`, and after a move
when the new clinic has its number and the gap is confirmed (2c).

```
npm run ops:restore-tenant -- set-up-reminders --tenant <id> --operator <you> --ticket <OPS-1234>
```

1. Run it like this first. It writes nothing and prints the whole list.
2. **A clinic restored from its own export:** it prints when the export was asked for. A visit the clinic itself cancelled or moved after that
   time is back in its old state, and nothing can see it. Ask the clinic which visits those are, and name each with `--leave-out <booking id>`. Such a
   visit gets no reminder: somebody calls. The step remembers them. There is no undo.
3. **After a move:** WhatsApp messages can wait unread in the old clinic. One can be a STOP or "I cannot come". WhatsApp can also have said there, during
   the maintenance, that a message of the clinic did not arrive. Either one puts the coming visit it belongs to on the call list. The others are printed by id: look at them first, then add `--accept-unprocessed-messages <number>`
   with exactly the number it printed. Another number is refused.
4. Run it with `--confirm`. Copy the list into the ticket. It holds booking ids, times and reasons, no names or numbers.
5. Give the call list to the clinic's manager before the opening, the earliest visits first. The clinic calls each patient and confirms it in the ticket.

What the step does by itself:
- A reminder that was sent already, here or in the old clinic, is never sent again. Also not when it may have failed (`outcome_not_known`).
- A reminder whose time is over is not sent late (`time_passed`). A later reminder of the same visit still goes out.
- After a move it takes over the opt-outs the old clinic recorded after the export. One whose number is not in the new clinic is printed by id: enter it by hand.
- After a move it compares each person with the old clinic, because a number can belong to somebody else by now. **Read these three before anybody calls:**
  - `person_erased_in_old_clinic`: do **not** contact that person. The new clinic cannot open like this: run the move again and do what it says (`source_erased_during_move`, step 2).
  - `number_changed_in_old_clinic`: do not use the number that is in the new clinic. Look the new one up in the old clinic (it can still be read).
  - `person_changed_in_old_clinic`: merged with another record, or put on hold or off hold. Look there first.
- **Known limit:** a first name that was corrected in the old clinic after the export is not compared. The reminder goes to the right number and greets with the old name.
- `message_failed_in_old_clinic`: a message to the patient about this visit (a confirmation, a new time, a reminder) did not arrive, and the clinic was never told. Call and
  tell the patient. This is about that one message: a later reminder of the visit still goes out.
  **Known limit:** when WhatsApp reports such a failure only after `release-connections` (2c), nobody is told: the old clinic does not get it any more, and the new one does not know the message. Ask the clinic to look, on the day of the opening, whether Gallabox shows a failed message (we have not checked that it does).
  **The daily warning `inbound.raw_messages_unprocessed` for the old clinic:** what WhatsApp said about its messages during the maintenance is kept there, and is counted after 30 days until the
  offboarding of the old clinic was asked for. Those that `set-up-reminders` showed need nothing more. The number also counts messages of patients that nobody processed: compare it with the list of that step.
- `switched_off_in_old_clinic`: the old clinic paused this automation or switched the message type off after the export. Ask whether it is still wanted.
- A reminder that already waits ends when its visit goes on the call list, so nobody is told twice.
- `changed_in_old_clinic`: the visit was cancelled, moved, given to another person or another Location there after the export. `only_in_old_clinic`: it was made there after the export and must be entered by hand.
- `location_changed_in_old_clinic`: the Location got another name or time zone there after the export, so a message would name the wrong place or hour. Check both in the old clinic, call,
  and correct the Location in the new clinic.
- `slot_taken`: another patient has that time by now. Call, **cancel the visit and book it again**; it cannot be moved.
- `no_location_settings`: the Location has no settings row (language, currency, holidays, business hours), so no message about a visit can go out. Its time zone does come
  with the export. An export since M12-06a holds the clinic's own row; for an older one a load gives the row of the country. So this appears only for a country without a pack. Ask a developer before you open.
- `no_reminder_workflow`: no active automation reminds this visit. Switch it on before you run the step, if the clinic wants it.

Running it twice sets nothing up twice. If it stopped, nothing was written: run it again. After another load, another `read-unite` or a cancelled move it must
be run again; the opening says so. The list a load prints itself is only "every booking still to come".

## 4. Reopen

**After a move, first finish section 2c.** The new tenant is refused (`connections_not_released`) until `release-connections` was run, also when the old clinic had
no number and no Page. The first opening then asks about these things. A clinic restored in place, or whose move was cancelled, is asked only about `location_not_on_unite` and `reminders_not_set_up`. Later maintenance asks none of them.

| Refusal | What it is about | What you add |
|---|---|---|
| `given_up_still_connected` | a **WhatsApp number or Page** you gave up and the old clinic still has. Better: release it first (2c) | `--accept-left-behind <connection id>`, one for each |
| `location_not_on_unite` | a **Location that Unite ran** and that is not connected to it now. Staff could book over visits made in Unite. Better: connect it (after a move 2c, step 1; after a restore in place "A lost Unite connection" in section 2), then `read-unite` and step 3 | `--accept-not-on-unite <location id>`, one for each, only when the Location has left Unite for good |
| `reminders_not_set_up` | the **reminders** of the coming visits are held (3) | nothing: run `set-up-reminders` |
| `messages_since_reminders` | **WhatsApp messages** reached the old clinic after step 3. One can be a STOP or "I cannot come" | nothing: look at them, run `set-up-reminders` again, open at once |
| `entries_left_behind` | **website entries and Meta leads** in the old clinic that nothing brings here (2, "Entries left behind") | `--accept-entries-left-behind`, once, without an id |

Reopen only after the clinic has checked its records, has gone through the call list and every `CHECK` list (step 2), and a staff member signed off in the ticket:

```
npm run ops:tenant-lifecycle -- end-maintenance --tenant <id> --reason <code> --operator <you> --ticket <OPS-1234> --confirm
```

`end-maintenance` prints `CALL NOW` with every reminder whose time passed between step 3 and the opening. Those are not sent late: the clinic calls. So open soon after step 3.

If the opening stopped half way, or says `waited_too_long` with "The opening has begun", run the same command again: it finishes the opening. Until then nothing can be loaded or read any more (`opening_begun`). Messages that reached the old clinic meanwhile no longer
stop it: they are printed as `CHECK NOW`. **Known limit:** a message that arrives in the very moment of the opening can miss that list. Look at the old clinic's messages once more after it.

Search, custom field filters and reports are rebuilt by the worker after maintenance ends.

**Partners' programs after a move.** Nothing tells a partner about the move, and **the last erasures may not have reached them**: webhooks wait while the old clinic is in
maintenance, and once it is marked as moved they are never sent (after a cancel and a reopening they are). The new clinic does not send them either: programs and webhook addresses do not come over, and its feed holds no entry of
an earlier erasure. A partner who is not told keeps the data of a person who was erased. So, for every clinic with programs, before the offboarding of the old one:

1. List the programs, as the database administrator. This only reads and shows ids and counts, no person:

   ```
   select sc.id as program, sc.status, e.id as endpoint,
            count(c.id) filter (where d.state <> 'delivered') as erasures_not_delivered
       from iam.service_client sc
       left join platform.webhook_endpoint e on e.tenant_id = sc.tenant_id and e.service_client_id = sc.id and e.deleted_at is null
       left join platform.webhook_delivery d on d.tenant_id = e.tenant_id and d.endpoint_id = e.id and d.kind = 'change'
       left join platform.change_entry c on c.tenant_id = d.tenant_id and c.id = d.change_entry_id and c.op = 'erased'
      where sc.tenant_id = '<old id>'
      group by sc.id, sc.status, e.id;
   ```

   A number above 0 is an erasure that partner's webhook did not get. A program without an endpoint, or with 0, can be behind too, when it reads the feed only now and then. So every program on the list is told.
   One with status `disabled` cannot read the feed any more but can still hold copies: the clinic asks that partner to delete all of them.
2. The clinic asks each partner to read the feed of the **old** clinic to its end (`GET /v1/changes`, with the program's old client; reading works until the offboarding freezes the old clinic, also after 30 days: the clean-up of the feed waits in maintenance) and to delete what it calls
   `erased`, `merged` or `removed_from_scope`. Do not send ids of people by e-mail.
3. The clinic registers the program again in the new clinic. The partner does the first load again and deletes every record that is in no list any more (`docs/api/syncing.md`). Ids are the same in both clinics.
4. Write in the ticket, per program id, that the partner confirmed both. Do not begin the offboarding of the old clinic before that, or the clinic decides otherwise in writing: afterwards the old feed cannot be read any more.

After a move, start the offboarding of the old clinic (`docs/runbooks/offboard-tenant.md`) only when the new one is open
and the clinic has confirmed its records. It starts from maintenance; do not try to reopen the old clinic first.

## 5. Cancel a move

Possible only while the new tenant has never left maintenance since the move began (`target_opened` otherwise), and before
the offboarding of the old clinic has begun:

```
npm run ops:restore-tenant -- cancel-move --from <old id> --to <new id> --operator <you> --ticket <OPS-1234> --confirm
```

- The new tenant can then only be offboarded. To move the clinic later, make another new tenant.
- **The same export can be used again while the old clinic stays closed:** `export-for-move` prints it again. Once the old clinic was open, a new one is needed.
- The old clinic stays in maintenance. Run `set-up-reminders` on it (step 3): it does not open before.
  Unite need not be read when nothing was loaded into it. **The unsent messages the move ended do not come back.**
- The command prints the ids of those visits. A dry run, and running it again, print the same list.
- If the old clinic has no number any more, every reminder is on the call list (`no_connection`). Connect the number after the
  opening, then start maintenance once more and run `set-up-reminders` again: it sets up what is still ahead.
- **If the number or the Page was already released (section 2c, step 3), the old clinic has none.** The same when a release was only started: a number that is
  still shown may have lost its webhook and receive nothing. `cancel-move` says so. First free what the new tenant holds:
  `npm run ops:move-connections -- release-connections --side target ...` (same `--from` and `--to`). Then open the old clinic, and its administrator
  removes what is still shown there and connects the same number and Page again in the settings.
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
