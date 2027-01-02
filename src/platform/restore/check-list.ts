// What a restore or move loaded that a person must check (M12-03), in plain words. The whole list, never cut.
//  - checkLines: for the operator's screen AND the ticket. Ids, codes and times only, never a name.
//  - screenOnlyLines (M12-02h): the names behind role ids, typed by the clinic. For the operator's screen only: never in
//    the ticket, the audit data or a log. The command prints them last, apart from the lists that are copied.
import type { RestoreAttention } from './core.ts';

const WHAT: Readonly<Record<string, string>> = {
  waiting_runs_ended:
    'automation runs that were waiting and are now ended. Their next step (a reminder, a recall, a Task) will NOT happen',
  workflow_role_missing:
    'workflows with a step for a role that is not in this tenant (choose the role again)',
  workflow_target_missing:
    'workflows with a step that names a person, a Location, a field, a stage or a lost reason that is not usable here (missing, retired, or not active staff): every run of that step is blocked until it is chosen again',
  notification_type_switched_off:
    'standard messages loaded switched OFF, because a Location or the workflow behind it is missing or not active',
  notification_type_without_template:
    'standard messages that are ON but have no approved template here: they send nothing until the template is there',
  role_permissions_left_out:
    'permissions the export gives a role and the role does not have here. Nothing was added, so nobody got more access. Compare each role with the clinic and add what is really missing',
  task_overdue_not_raised:
    'Tasks already overdue at the load: no alert and no workflow starts for them here. An alert may already have gone out before (in a move: in the old clinic). Somebody must look at each one',
  messages_not_sent:
    'WhatsApp messages that were still waiting in the export. They were NOT sent and will not be: tell the patient another way if it still matters',
  messages_outcome_unknown:
    'WhatsApp messages that were being sent at the export: nobody knows whether they arrived. Never sent again from here',
  opt_out_kept:
    'WhatsApp senders with two different answers: a STOP in the export and none here. The STOP is kept (ids of the sender rows)',
  ad_connection_kept:
    'connections to Meta or Google in the export that were NOT loaded, because the business already has one for that platform and purpose here. The one here was kept (ids of the exported connections)',
  lead_source_unknown:
    'Leads whose first contact source is now "unknown": this export is older than format 4 and does not hold it. Reports by source count them there',
  lead_source_cleared:
    'Leads whose named source is not in this tenant (it has its own with the same key): only the category of the source is kept',
  bulk_changes_ended:
    'bulk stage changes that were still running at the export and are now cancelled. The Leads they had not reached keep their stage: start a new one if it still matters',
  inactivity_changes_ended:
    'inactivity changes that were still closing Leads at the export and are now cancelled. The other Leads stay open',
  booking_slot_taken:
    'restored visits whose time had been given to another visit when they were put back: the doctor, room or chair can have two at that time, and the calendar does not show it. The visit cannot be given another time: call the patient, then cancel it and book it again at a free time (booking ids)',
  booking_slot_not_restored:
    'coming visits whose doctor, room or time slot is missing or does not fit the time of the visit, for example because the visit was changed after the export, or the doctor or room is not here. Somebody else can be booked at that time: check each one in the calendar (booking ids)',
  resource_type_missing:
    'doctors, rooms or chairs that are NOT here, because the export does not hold their type (an export of format 1 to 4 holds no types). Add each one again (ids of the doctors, rooms or chairs)',
  visit_without_slot:
    'coming visits without a time slot, because this export is older than format 5 and holds none. Somebody else can be booked at that time: work through them before the clinic takes bookings. Call the patient, then cancel the visit and book it again with its doctor (booking ids)',
  schedule_changed_since:
    'opening hours, working hours, breaks, days off, closures, booking rules or service choices of the export that are NOT here: something about that Location, doctor, room or service was changed after the export, or they do not fit what is here now. Compare them with the clinic (ids of the Location, doctor, room or service)',
  parameter_differs:
    'business settings whose value here is not the last one of the export. The value here was kept',
  parameter_out_of_bounds:
    'business settings with a value in the export that the limits of today do not allow, or that this version does not know. That value was NOT loaded: look at the value that counts here now, and choose again if needed',
  field_default_differs:
    'new text fields are NOT treated as health data here, but were in the export. Nothing was changed: decide with the clinic',
  field_default_stricter:
    'new text fields are treated as health data here; the old clinic had chosen that they are not. The careful setting was kept: the clinic can choose again',
  sign_in_policy_differs:
    'the sign-in rule here is not the one of the export. The rule here was kept. Nothing compared which of the two is stricter: look at it with the clinic',
  sign_in_policy_lost:
    'there is NO sign-in rule here. The audit log says that the clinic had one, and the export does not hold it: the clinic must choose it again before the reopening',
  sign_in_policy_older:
    'the sign-in rule here is not the one the clinic chose last, says the audit log. That choice is not in the export: the clinic must look at the rule before the reopening',
  ip_list_empty:
    'the IP list is EMPTY, so staff can sign in from any address. The audit log says that it was emptied after the export, so the entries of the export were not loaded. Ask the clinic whether that is what it wants (ids of the entries in the export)',
  ip_list_lost:
    'the IP list is EMPTY, so staff can sign in from any address. The audit log says that the clinic had a list, and the export does not hold it. Enter it again before the reopening (ids of the entries, where known; the addresses are not known here)',
  ip_list_differs:
    'entries of the IP list that are only here or only in the export. The list here was kept: nothing was added to it and nothing taken off. Compare it with the clinic (ids of the entries)',
  ip_list_added_missing:
    'entries that the clinic added to the IP list after the export and that are NOT here. Enter them again, or the staff behind them can be locked out (ids of the entries; the addresses are not known here)',
  ip_list_removed_back:
    'entries that were taken off the IP list after the export and are back: without them the list would be empty, and staff could sign in from any address. From there people can sign in again. Enter the entries of today first, then take these off (ids of the entries)',
  operator_locations_empty:
    'the list of places the operator may ask from is EMPTY, so the operator can ask from any place. The audit log says that it was emptied after the export, so the entries of the export were not loaded. Ask the clinic whether that is what it wants (ids of the entries in the export)',
  operator_locations_lost:
    'the list of places the operator may ask from is EMPTY, so the operator can ask from any place. The audit log says that the clinic had a list, and the export does not hold it. Enter it again before the reopening (ids of the entries, where known; their names are not known here)',
  operator_locations_differs:
    'places the operator may ask from that are only here or only in the export. The list here was kept: nothing was added to it and nothing taken off. Compare it with the clinic (ids of the entries)',
  operator_locations_added_missing:
    'places the operator may ask from that the clinic added after the export and that are NOT here. Enter them again if they are still wanted (ids of the entries; their names are not known here)',
  unite_connection_missing:
    'Unite connections that the clinic had and that are NOT here. A load never makes one, because the export holds no key. Run connect-unite for this clinic, then the same restore again. Never make a new one in the settings instead (ids of the connections)',
  unite_location_missing:
    'Locations that were bound to a Unite clinic and are not bound here. Nothing is read from Unite for them until they are bound again: run connect-unite for this clinic. The clinic does not open before that, and their coming visits get no reminder (Location ids)',
  unite_writes_open:
    'changes to visits that were on their way to Unite at the export. They will NOT be sent from here, and nobody knows whether Unite has them. Compare each visit with Unite; it also stands in the attention list of the clinic, and its reminder waits until that item is closed (booking ids)',
  unite_writes_without_visit:
    'changes that were on their way to Unite at the export, of visits that are NOT here. They will not be sent, and nothing in the clinic shows them. Unite may have the appointment: look there for a visit made or changed shortly before the export (ids the visits had in the export)',
  unite_items_not_loaded:
    'open items of the Unite attention list and changes on their way to Unite that are NOT here yet, because the Unite connection is not here. In a move: run connect-unite and then the same move again. If the clinic does not use Unite any more: ask the patient about each visit (booking ids)',
  month_close_kept:
    'closed months of the referral report whose numbers here are not those of the export. The numbers here were kept (first day of each month)',
  month_line_kept:
    'corrections of the referral report that were not loaded, because a month closed here holds the same correction already. The one here was kept: compare the two amounts (ids of the corrections in the export)',
  invoice_without_visit:
    'invoices that are here without their visit, because the visit is not here. They count in no report by visit (ids of the invoices)',
  // M15-FU-EXPORT, isolation review L5
  ai_key_missing:
    'AI jobs that are switched ON (the automatic reply among them) whose AI provider has no key here. Nothing is sent or asked until the key is entered again, or the job is switched off: tell the business (job codes)',
  operator_locations_removed_back:
    'places the operator may ask from that were taken off after the export and are back: without them the list would be empty, and the operator could ask from any place. Enter the places of today first, then take these off (ids of the entries)',
};

export function checkLines(attention: Readonly<Record<string, RestoreAttention>>): string[] {
  return Object.entries(attention).flatMap(([code, a]) => {
    const head = `CHECK ${WHAT[code] ?? code}: ${a.count}`;
    const list = a.runs
      ? [
          '  record, workflow, step, when that step was due (UTC); the earliest first',
          ...a.runs.map(
            (r) =>
              `  ${r.recordType} ${r.recordId}  workflow ${r.workflowId}${r.setupId ? `  setup ${r.setupId}` : ''}  step ${r.stepId ?? 'not known'}  ` +
              `${r.dueAt ? r.dueAt.toISOString() : 'due time not known'}${r.alreadyDue ? '  ALREADY DUE' : ''}${r.recordMissing ? '  record not restored' : ''}${r.laterSetupsNotStarted ? '  LATER SETUPS NOT STARTED' : ''}`,
          ),
        ]
      : a.roles
        ? a.roles.map((r) => `  role ${r.roleId}: ${r.permissions.join(', ')}`)
        : a.ids.map((id) => `  ${id}`);
    return [head, ...list, `  end of this list: ${a.count}`];
  });
}

export function screenOnlyLines(attention: Readonly<Record<string, RestoreAttention>>): string[] {
  const roles = Object.values(attention).flatMap((a) => a.roles ?? []);
  if (roles.length === 0) return [];
  return [
    '',
    'ON YOUR SCREEN ONLY, NOT FOR THE TICKET: the names of the roles in the CHECK list',
    // quoted and escaped: a name is the clinic's own text and must not control the terminal
    ...roles.map((r) => `  role ${r.roleId} = ${JSON.stringify(r.name)}`),
    'END OF THE PART THAT IS NOT FOR THE TICKET',
  ];
}
