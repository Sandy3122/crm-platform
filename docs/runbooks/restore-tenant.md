# Runbook: restore or move a tenant (clinic) from its export (M11-12, M11-13, M11-18; PADR-021, PADR-058 D)

A restore puts lost records of a clinic back from its own export. A move loads the export into a new, empty tenant.
Both are operator commands (`npm run ops:restore-tenant`), need a ticket, and only add records: a live record is never
changed or deleted. They send no message and start no automation. That is also why **reminders are not set up again**.

## 1. Before you start

- A finished export of the clinic (its id), the tenant id, your operator handle and the ticket (`OPS-1234`). Run on an
  operations host with the API's `CRM_DB_*` and file storage settings.
- Stop what caused the damage first. Then put the clinic in maintenance (for a move: the new tenant; the old one must be
  in maintenance or suspended):

```
npm run ops:tenant-lifecycle -- start-maintenance --tenant <id> --reason <code> --operator <you> --ticket <OPS-1234> --confirm
```

## 2. Load the export

```
npm run ops:restore-tenant -- restore --tenant <id> --export <export id> --operator <you> --ticket <OPS-1234>
npm run ops:restore-tenant -- move --from <old id> --to <new id> --export <export id> --operator <you> --ticket <OPS-1234>
```

Without `--confirm` it checks everything and prints how many records it would load. Add `--confirm` to load.

- `Refused (<code>)`: the code says what to fix. Records may already be loaded; run the same command again.
- The output also names what is never restored (people are invited again, connections connected again) and role
  assignments an administrator must review.

## 3. The call list (patient safety: do not skip)

The confirmed run prints `REMINDERS WERE NOT SET UP AGAIN` and a call list: every restored booking that is still to
come, by booking id and start time (UTC). These patients get **no automatic reminder**. There is no limit on how far
ahead the list goes, and its last line repeats the total, so you can see that nothing was cut off.

1. Copy the whole list into the ticket. It holds no names or numbers.
2. Before maintenance ends, give it to the clinic's manager. Earliest visits first.
3. The clinic checks each booking against its diary (or Unite), because the export can be older than a change, and then
   calls the patient.
4. The clinic confirms in the ticket that every booking on the list was handled.

If the list was lost, or the run stopped half way, run the same command with `--confirm` again while the tenant is in
maintenance: it loads nothing twice and prints the whole list again, less the bookings that have started since.

The list holds restored bookings only. A booking that was never lost keeps its reminder, but a reminder that fell due
during maintenance can go out late or not at all: ask the clinic to check its visits of the next day too.

## 4. Reopen

Reopen only after the clinic has checked its records and a staff member signed off in the ticket:

```
npm run ops:tenant-lifecycle -- end-maintenance --tenant <id> --reason <code> --operator <you> --ticket <OPS-1234> --confirm
```

Search, custom field filters and reports are rebuilt by the worker after maintenance ends.
