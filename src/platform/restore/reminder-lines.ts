// What the reminders step before a restored or moved clinic opens tells the operator (M12-02c): the call list and what else a person
// must do. Booking, workflow and message ids, step names, codes and times only: never a name, a number or a contact id.
import type { CallReason, SetUpRemindersReport } from './reminders.ts';

const WHY: Readonly<Record<CallReason, string>> = {
  person_erased_in_old_clinic:
    'a person of this visit was erased in the old clinic after the export: do NOT contact that person. The clinic cannot open like this: run the move again, it says how to go on',
  number_changed_in_old_clinic:
    'the patient has another number in the old clinic, and the one here may belong to somebody else: do not use it, look it up in the old clinic',
  person_changed_in_old_clinic:
    'the patient was merged with another record or put on hold in the old clinic after the export, or a hold ended there: look there before you call',
  left_out: 'you left it out',
  changed_in_old_clinic:
    'it was cancelled, moved or changed in the old clinic after the export: ask the clinic which is right',
  location_changed_in_old_clinic:
    'its Location has another name or time zone in the old clinic since the export: check the place and the hour there before you call',
  slot_taken:
    'another patient has this time by now: call, cancel it and book it again. It cannot be moved, and it gets no reminder',
  partly_sent: 'some of the group have the reminder, some do not',
  sent_for_old_time: 'the patient holds a reminder with another time',
  outcome_not_known: 'a reminder was handed over, and nobody knows whether it arrived',
  sent_by_earlier_version: 'an earlier version of the automation sent something for it',
  unite_item_open: 'the attention queue has an open item about it',
  unite_not_read: 'its Location was not compared with Unite: it may be cancelled or moved there',
  contact_not_usable:
    'no message may or can go to the patient (opted out, no mobile number, on hold, or merged)',
  message_waiting: 'the patient wrote to the old clinic after the export, and nobody read it there',
  message_failed_in_old_clinic:
    'a message to the patient about this visit did not arrive (WhatsApp said so while the old clinic was in maintenance): call and tell the patient. Reminders set up for a later time still go out',
  switched_off_in_old_clinic:
    'the old clinic switched this reminder off after the export: ask the clinic whether it is still wanted',
  time_passed: 'the time of the reminder is over; it is not sent late',
  run_ended_before: 'its automation ended for another reason, so it is not started a second time',
  cannot_be_set_up: 'the automation cannot be started in the middle',
  no_reminder_workflow: 'no active automation reminds this visit',
  no_connection: 'its Location has no WhatsApp number',
  template: 'the message template is missing or not approved',
  no_location_settings:
    'its Location has no settings row (language, holidays, business hours): ask a developer before you open',
  some_contacts_not_usable: 'some of the group cannot get a message; the others are reminded',
  only_in_old_clinic: 'it exists only in the old clinic: made there after the export. Enter it by hand',
};

export function reminderLines(r: SetUpRemindersReport, now: Date): string[] {
  const out: string[] = [];
  const count = (group: string) => r.lines.filter((l) => l.group === group).length;
  if (r.exportRequestedAt) {
    const hours = Math.floor((now.getTime() - r.exportRequestedAt.getTime()) / 3_600_000);
    out.push(
      `The export was asked for at ${r.exportRequestedAt.toISOString()} (${hours} hour(s) ago). A visit the clinic itself cancelled or moved after that is back in its OLD state, and nothing can see it: ask the clinic, and name each one with --leave-out <booking id>.`,
    );
  }
  const reasons = new Map<string, number>();
  for (const l of r.lines) {
    const k = l.group === l.reason ? l.group : `${l.group}, ${l.reason}`;
    reasons.set(k, (reasons.get(k) ?? 0) + 1);
  }
  out.push(
    `reminders: ${count('set_up')} set up, ${count('call')} on the call list, ${count('nothing')} nothing to do`,
  );
  for (const [k, n] of [...reasons].sort()) out.push(`  ${k}: ${n}`);
  if (r.ended > 0) out.push(`waiting reminders ended, because their visit is judged anew: ${r.ended}`);
  if (r.goesOn.length > 0) {
    out.push(
      `GOES ON: ${r.goesOn.length} later Setup(s) of those automations are not reminders and still run (for example a task after the visit). Booking id, automation, Setup:`,
    );
    for (const g of r.goesOn) out.push(`  ${g.bookingId}  ${g.workflowId}  ${g.setupId}`);
  }
  if (r.notStarted.length > 0) {
    out.push(
      `NOT STARTED: ${r.notStarted.length} Setup(s) of these automations are not reminders, had not started for the visit and will NOT start (for example a review request after the visit). Do it by hand if it is still wanted. Booking id, automation, Setup:`,
    );
    for (const g of r.notStarted) out.push(`  ${g.bookingId}  ${g.workflowId}  ${g.setupId}`);
  }
  if (r.leadRunsEnded.length > 0) {
    out.push(
      `LEAD MESSAGES ENDED: ${r.leadRunsEnded.reduce((n, x) => n + x.count, 0)} waiting automation run(s) about a lead or a contact still had a message ahead and were ended (no message, no task). Automation, runs:`,
    );
    for (const x of r.leadRunsEnded) out.push(`  ${x.workflowId}  ${x.count}`);
  }
  if (r.optOuts.copied > 0) out.push(`opt-outs (STOP) of the old clinic taken over: ${r.optOuts.copied}`);
  if (r.optOuts.unmatched.length > 0) {
    out.push(
      `opt-outs (STOP) of the old clinic whose number or thread is not here: ${r.optOuts.unmatched.length}. Look them up in the old clinic and enter each by hand:`,
    );
    for (const id of r.optOuts.unmatched) out.push(`  ${id}`);
  }
  for (const id of r.uniteNotWorking)
    out.push(
      `location ${id}: its visits come from Unite, and it is not connected or was not compared. No later change in Unite reaches the clinic until that works.`,
    );
  if (r.untied.length > 0) {
    out.push(
      `WARNING: ${r.untied.length} WhatsApp message(s) wait in the old clinic and belong to nobody on the call list: unread ones from patients (one may be a STOP or a cancelled visit), and messages of the clinic that did not arrive. Look at them first, then add --accept-unprocessed-messages ${r.untied.length}:`,
    );
    const failed = new Map(r.untiedFailed.map((m) => [m.id, m.bookingId]));
    for (const id of r.untied)
      out.push(
        failed.has(id)
          ? `  ${id}  a message of the clinic that did not arrive, about ${failed.get(id) ? `visit ${failed.get(id)}` : 'no visit'}`
          : `  ${id}`,
      );
  }
  const call = r.lines.filter((l) => l.group === 'call');
  if (call.length === 0) out.push('CALL LIST: empty.');
  else {
    out.push(
      'CALL LIST. No automatic reminder goes out for these, unless the reason says so. Booking id, visit time (UTC), reminder, reason:',
    );
    for (const l of call)
      out.push(
        `  ${l.bookingId}  ${l.startsAt.toISOString()}  ${l.stepId ? `${l.workflowId}/${l.stepId}` : '-'}  ${l.reason}`,
      );
    out.push(`End of the call list: ${call.length} line(s). What the reasons mean:`);
    for (const reason of [...new Set(call.map((l) => l.reason))].sort())
      out.push(`  ${reason}: ${WHY[reason as CallReason]}`);
  }
  return out;
}
