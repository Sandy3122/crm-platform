// The words of the state commands, the Close account steps and the move steps, and their activity-log names (M17-09,
// M17-10). Free of the business words, so business-words.ts can use them for the recent actions list.
import {
  CLOSE_STEPS,
  type CloseStep,
  MOVE_STEPS,
  type MoveStep,
  STATE_COMMANDS,
  type StateCommand,
} from '@ops/api/business-actions';
import { t } from '@ops/lib/t';

export function commandWord(c: StateCommand): string {
  switch (c) {
    case 'suspend':
      return t('ops.state.cmd.suspend', 'Suspend');
    case 'reactivate':
      return t('ops.state.cmd.reactivate', 'Reactivate');
    case 'extend':
      return t('ops.state.cmd.extend', 'Extend the suspension');
    case 'start_maintenance':
      return t('ops.state.cmd.startMaintenance', 'Start maintenance');
    case 'end_maintenance':
      return t('ops.state.cmd.endMaintenance', 'End maintenance');
  }
}

export function commandHelp(c: StateCommand): string {
  switch (c) {
    case 'suspend':
      return t(
        'ops.state.help.suspend',
        'Staff can no longer sign in and nothing is sent to customers. Admins are told. The business needs a clinic phone first.',
      );
    case 'reactivate':
      return t('ops.state.help.reactivate', 'The business works again as before. Admins are told.');
    case 'extend':
      return t(
        'ops.state.help.extend',
        'Moves the decision day later. The business stays suspended; nothing changes on the decision day by itself.',
      );
    case 'start_maintenance':
      return t(
        'ops.state.help.startMaintenance',
        'Holds the business still for a restore or a move. The maintenance banner tells admins.',
      );
    case 'end_maintenance':
      return t(
        'ops.state.help.endMaintenance',
        'Opens the business again. Reminders whose time passed while it was held are listed, so someone can call.',
      );
  }
}

export function closeStepWord(step: CloseStep): { title: string; help: string } {
  switch (step) {
    case 'request':
      return {
        title: t('ops.close.request', 'Record the request'),
        help: t('ops.close.request.help', 'The business asked to close, through a verified ticket.'),
      };
    case 'freeze':
      return {
        title: t('ops.close.freeze', 'Freeze'),
        help: t(
          'ops.close.freeze.help',
          'Ends every session and turns off service clients. Nothing new comes in.',
        ),
      };
    case 'export':
      return {
        title: t('ops.close.export', 'Export for the business'),
        help: t(
          'ops.close.export.help',
          'Makes the full export the business admin downloads. Enter the admin’s membership id.',
        ),
      };
    case 'confirm':
      return {
        title: t('ops.close.confirm', 'Business confirms receipt'),
        help: t(
          'ops.close.confirm.help',
          'The business admin checks the export and sends us its SHA-256. We pass on their value; we never make it up.',
        ),
      };
    case 'delete':
      return {
        title: t('ops.close.delete', 'Delete'),
        help: t(
          'ops.close.delete.help',
          'After the waiting period: removes the business’s data, files, keys and outside connections. This cannot be undone.',
        ),
      };
  }
}

export const moveStepWord = (step: MoveStep): string =>
  step === 'export_for_move'
    ? t('ops.move.exportForMove', 'Export for a move')
    : t('ops.move.cancelMove', 'Cancel a move');

/** The activity-log words of these panels' actions (the recent actions list); null for a code they do not own. */
export function laterActionWord(action: string): string | null {
  if (action === 'plan.edit') return t('ops.action.planEdit', 'Plan catalogue changed');
  if (action === 'business.clinic_phone') return t('ops.action.clinicPhone', 'Clinic phone changed');
  const [scope, kind, last] = action.split('.');
  if (scope !== 'business' || !last) return null;
  if (kind === 'state_change' && (STATE_COMMANDS as readonly string[]).includes(last))
    return t('ops.action.stateCommand', 'State: {command}', { command: commandWord(last as StateCommand) });
  if (kind === 'close' && (CLOSE_STEPS as readonly string[]).includes(last))
    return t('ops.action.closeStep', 'Close account: {step}', {
      step: closeStepWord(last as CloseStep).title,
    });
  if (kind === 'move' && (MOVE_STEPS as readonly string[]).includes(last))
    return moveStepWord(last as MoveStep);
  return null;
}
