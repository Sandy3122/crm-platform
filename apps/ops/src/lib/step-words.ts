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
        'Staff can no longer sign in and nothing is sent to customers. Admins are told. The business needs a business phone first.',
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
  if (action === 'business.clinic_phone') return t('ops.action.clinicPhone', 'Business phone changed');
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

/** The state of an export, in words (queued, running, done, failed). */
export function exportStateWord(state: string): string {
  switch (state) {
    case 'queued':
      return t('ops.export.state.queued', 'waiting to start');
    case 'running':
      return t('ops.export.state.running', 'being made');
    case 'done':
      return t('ops.export.state.done', 'ready');
    case 'failed':
      return t('ops.export.state.failed', 'failed; ask for a new one');
    default:
      return state;
  }
}

const NOT_EXPORTED: Record<string, () => string> = {
  message_contents: () =>
    t(
      'ops.gap.messageContents',
      'Pictures, voice notes, pressed reply buttons, and messages, leads and form entries not yet processed',
    ),
  emergency_access_notes: () => t('ops.gap.emergencyAccessNotes', 'The typed reasons for emergency access'),
  workflows: () =>
    t('ops.gap.workflows', 'Workflows, notification settings, message templates and automation history'),
  webhook_endpoints: () => t('ops.gap.webhookEndpoints', 'Webhook addresses partners registered'),
  messages: () => t('ops.gap.messages', 'Message bodies and history on WhatsApp'),
  messaging_choices: () =>
    t('ops.gap.messagingChoices', 'WhatsApp consent records and preferred contact times'),
  forms: () => t('ops.gap.forms', 'Website forms, lead form mappings and their answers'),
  lead_history: () => t('ops.gap.leadHistory', 'Where each lead first came from and how it changed'),
  record_links: () => t('ops.gap.recordLinks', 'Contact merge history and the people a deal is about'),
  booking_details: () => t('ops.gap.bookingDetails', 'Booking resources, opening hours and booking rules'),
  settings: () => t('ops.gap.settings', 'Saved views, language, currency and sign-in settings'),
  access_history: () => t('ops.gap.accessHistory', 'Emergency access grants and operator access requests'),
  connected_system_setup: () =>
    t('ops.gap.connectedSystemSetup', 'Connected system setup: Unite, mappings, Meta Pages'),
  money_and_referrals: () =>
    t('ops.gap.moneyAndReferrals', 'Invoices read from the connected system and referral closes'),
  lead_visits: () => t('ops.gap.leadVisits', 'The website visit and ad click of each lead'),
  automation_setups: () => t('ops.gap.automationSetups', 'Which automation Setup each run belonged to'),
  tracking_setup: () => t('ops.gap.trackingSetup', 'Tracking script websites, URL values and source rules'),
  incoming_webhooks: () => t('ops.gap.incomingWebhooks', 'Incoming webhooks and their field maps'),
  qualified_stages: () => t('ops.gap.qualifiedStages', 'Which stages count as qualified'),
  chat_clicks: () => t('ops.gap.chatClicks', 'WhatsApp ad clicks joined to conversations'),
  ad_sharing_choices: () =>
    t('ops.gap.adSharingChoices', 'Each person’s choice about sharing results with ad platforms'),
  ad_results: () =>
    t('ops.gap.adResults', 'What results are sent to ad platforms, the rules and the record of each send'),
  ad_result_connections: () =>
    t('ops.gap.adResultConnections', 'Which Meta and Google accounts results are sent to'),
  lead_request_channel: () => t('ops.gap.leadRequestChannel', 'How each lead’s request came in'),
  lead_click_marks: () => t('ops.gap.leadClickMarks', 'Which kinds of ad click id each lead had'),
  task_automation: () => t('ops.gap.taskAutomation', 'Which automation an admin task is about'),
  campaign_costs: () => t('ops.gap.campaignCosts', 'What each ad campaign cost per month'),
  whatsapp_tracking: () =>
    t(
      'ops.gap.whatsappTracking',
      'WhatsApp tracking settings of websites, and the visitor ids chats and leads matched',
    ),
};

/** What a not-exported code means, in words (the code itself when it is a new one). */
export function notExportedWord(code: string): string {
  return NOT_EXPORTED[code]?.() ?? code;
}
