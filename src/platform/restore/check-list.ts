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
  lead_source_unknown:
    'Leads whose first contact source is now "unknown": this export is older than format 4 and does not hold it. Reports by source count them there',
  lead_source_cleared:
    'Leads whose named source is not in this tenant (it has its own with the same key): only the category of the source is kept',
  bulk_changes_ended:
    'bulk stage changes that were still running at the export and are now cancelled. The Leads they had not reached keep their stage: start a new one if it still matters',
  inactivity_changes_ended:
    'inactivity changes that were still closing Leads at the export and are now cancelled. The other Leads stay open',
};

export function checkLines(attention: Readonly<Record<string, RestoreAttention>>): string[] {
  return Object.entries(attention).flatMap(([code, a]) => {
    const head = `CHECK ${WHAT[code] ?? code}: ${a.count}`;
    const list = a.runs
      ? [
          '  record, workflow, step, when that step was due (UTC); the earliest first',
          ...a.runs.map(
            (r) =>
              `  ${r.recordType} ${r.recordId}  workflow ${r.workflowId}  step ${r.stepId ?? 'not known'}  ` +
              `${r.dueAt ? r.dueAt.toISOString() : 'due time not known'}${r.alreadyDue ? '  ALREADY DUE' : ''}${r.recordMissing ? '  record not restored' : ''}`,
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
