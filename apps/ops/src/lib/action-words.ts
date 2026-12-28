// The words of Plan and limits, State, Close account, Restore or move and the plan editor (M17-08 to M17-10), from codes
// (the server sends codes only; its own text is never shown). Plain sentence case.
import type { Phase } from '@ops/api/business-actions';
import { OpsError } from '@ops/api/client';
import { stateWord } from '@ops/lib/business-words';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';

export function limitWord(name: string): string {
  const words: Record<string, string> = {
    locations: t('ops.limit.locations', 'Locations'),
    staff: t('ops.limit.staff', 'Staff seats'),
    webhook_endpoints: t('ops.limit.webhookEndpoints', 'Webhook endpoints'),
    automation_actions_month: t('ops.limit.automationActionsMonth', 'Automation actions a month'),
    ai_requests_month: t('ops.limit.aiRequestsMonth', 'AI requests a month'),
    partner_api_per_minute: t('ops.limit.partnerApiPerMinute', 'Partner API calls a minute'),
    ui_per_minute: t('ops.limit.uiPerMinute', 'Screen requests a minute'),
    search_per_user_per_minute: t('ops.limit.searchPerUserPerMinute', 'Searches a minute per user'),
    contact_tag_definitions: t('ops.limit.contactTagDefinitions', 'Contact tags'),
    tags_per_contact: t('ops.limit.tagsPerContact', 'Tags on one contact'),
    exports_per_day: t('ops.limit.exportsPerDay', 'Exports a day'),
  };
  return words[name] ?? name;
}

export const phaseWord = (phase: Phase): string =>
  phase === 'maintenance' ? t('ops.business.mode.maintenance', 'Maintenance') : stateWord(phase);

/** The words of a refusal code of set-plan, the plan editor, the lifecycle, offboarding or a move. */
export function refusalWord(code: string): string {
  const words: Record<string, string> = {
    // set-plan and the plan editor
    unknown_plan: t('ops.refused.unknownPlan', 'There is no plan with that code.'),
    unknown_limit: t('ops.refused.unknownLimit', 'One of the limits is not known.'),
    not_overridable: t('ops.refused.notOverridable', 'Rate limits come from the plan only.'),
    override_out_of_bounds: t(
      'ops.refused.overrideOutOfBounds',
      'An override is outside what the plan allows.',
    ),
    missing_limit: t('ops.refused.missingLimit', 'Every limit needs a value, a lowest and a highest.'),
    not_whole_number: t('ops.refused.notWholeNumber', 'Use whole numbers only.'),
    value_outside_bounds: t(
      'ops.refused.valueOutsideBounds',
      'A value is outside its own lowest and highest.',
    ),
    overrides_outside_bounds: t(
      'ops.refused.overridesOutsideBounds',
      'Some businesses on this plan have overrides the new bounds would not allow. Change their overrides first.',
    ),
    // the lifecycle
    illegal_transition: t(
      'ops.refused.illegalTransition',
      'This change is not allowed from the business’s current state.',
    ),
    clinic_phone_missing: t(
      'ops.refused.clinicPhoneMissing',
      'Add a business phone first: customers need a number to call while the business is suspended.',
    ),
    unknown_tenant: t('ops.refused.unknownTenant', 'This business could not be found.'),
    moved_out: t('ops.refused.movedOut', 'This business was moved to another one. It can only be closed.'),
    move_unfinished: t('ops.refused.moveUnfinished', 'The move into this business has not finished loading.'),
    connection_gap_open: t(
      'ops.refused.connectionGapOpen',
      'A number or Page was released for this business, and nobody has confirmed the gap yet.',
    ),
    connections_not_released: t(
      'ops.refused.connectionsNotReleased',
      'The old business may still hold its number and Page. Run the release first.',
    ),
    given_up_still_connected: t(
      'ops.refused.givenUpStillConnected',
      'Some connections that were given up are still on the old business.',
    ),
    reminders_not_set_up: t(
      'ops.refused.remindersNotSetUp',
      'Reminders for coming visits are held until the reminders step has run.',
    ),
    messages_since_reminders: t(
      'ops.refused.messagesSinceReminders',
      'Messages reached the old business after the reminders step. Someone needs to look at them.',
    ),
    location_not_on_unite: t(
      'ops.refused.locationNotOnUnite',
      'Unite ran a location that is not connected to it.',
    ),
    entries_left_behind: t(
      'ops.refused.entriesLeftBehind',
      'The old business received website entries or leads that nothing brings here.',
    ),
    erasures_not_copied: t(
      'ops.refused.erasuresNotCopied',
      'Erasures done in the old business are not copied here yet.',
    ),
    waited_too_long: t(
      'ops.refused.waitedTooLong',
      'The opening took too long and stopped half way. Run it again to finish.',
    ),
    // offboarding
    out_of_order: t('ops.refused.outOfOrder', 'Do the steps in order. The step before this one is not done.'),
    retention_hold: t(
      'ops.refused.retentionHold',
      'A retention hold keeps this business’s data. It cannot be deleted now.',
    ),
    not_export_admin: t('ops.refused.notExportAdmin', 'That membership is not an admin of this business.'),
    export_not_ready: t(
      'ops.refused.exportNotReady',
      'The export is not ready yet. Try again in a few minutes.',
    ),
    checksum_mismatch: t(
      'ops.refused.checksumMismatch',
      'That SHA-256 does not match the export. Ask the business admin to check it again.',
    ),
    export_damaged: t(
      'ops.refused.exportDamaged',
      'A file of the export is missing or changed. Make the export again.',
    ),
    waiting_period: t(
      'ops.refused.waitingPeriod',
      'The waiting period after the confirmation has not ended.',
    ),
    work_in_flight: t(
      'ops.refused.workInFlight',
      'Work of this business is still running. Try again in a few minutes.',
    ),
    outside_failed: t(
      'ops.refused.outsideFailed',
      'An outside system did not answer. Nothing was deleted; try again.',
    ),
    files_unavailable: t('ops.refused.filesUnavailable', 'File storage is not available on this server.'),
    secrets_unavailable: t(
      'ops.refused.secretsUnavailable',
      'The key store is not available on this server.',
    ),
    late_secrets_left: t(
      'ops.refused.lateSecretsLeft',
      'Some keys of this closed business could not be cleared.',
    ),
    export_incomplete: t('ops.refused.exportIncomplete', 'The export does not hold everything yet.'),
    not_exported_unknown: t('ops.refused.notExportedUnknown', 'One of the accepted gaps is not on the list.'),
    // moves
    tenant_deleted: t('ops.refused.tenantDeleted', 'One of the businesses is closed.'),
    not_in_maintenance: t('ops.refused.notInMaintenance', 'The business must be in maintenance first.'),
    sandbox_tenant: t('ops.refused.sandboxTenant', 'Test businesses cannot be moved.'),
    same_tenant: t('ops.refused.sameTenant', 'A business cannot be moved onto itself.'),
    source_live: t('ops.refused.sourceLive', 'Put the business in maintenance before moving it.'),
    source_suspended: t(
      'ops.refused.sourceSuspended',
      'The business is suspended and its reminders still go out. Reactivate it, start maintenance, then try again.',
    ),
    source_moved: t('ops.refused.sourceMoved', 'This business was already moved.'),
    move_cancelled: t('ops.refused.moveCancelled', 'The move was cancelled while it ran.'),
    cancel_unfinished: t(
      'ops.refused.cancelUnfinished',
      'A cancel of this move stopped half way. Run the cancel again.',
    ),
    target_not_new: t('ops.refused.targetNotNew', 'A move only goes into a new, empty business.'),
    wrong_way_round: t('ops.refused.wrongWayRound', 'The two businesses are the wrong way round.'),
    not_moved: t('ops.refused.notMoved', 'This business is not marked as moved to that one.'),
    target_opened: t('ops.refused.targetOpened', 'The new business left maintenance after the move began.'),
    offboarding_started: t('ops.refused.offboardingStarted', 'Closing this business has already started.'),
  };
  return words[code] ?? t('ops.refused.other', 'Refused ({code}).', { code });
}

/** The words for a refused or failed action of these panels. */
export function actionProblemWords(e: unknown): string {
  if (e instanceof OpsError && (e.code === 'conflict' || e.code === 'validation_failed')) {
    const code = e.errors[0]?.code;
    if (code === 'erasures_not_copied' && e.count !== null)
      return t(
        'ops.refused.erasuresNotCopiedCount',
        '{count, plural, one {# erased record is} other {# erased records are}} not in this business yet. Run the move again.',
        { count: e.count },
      );
    if (code && code !== 'required') return refusalWord(code);
    if (e.code === 'validation_failed') return t('ops.problem.checkFields', 'Check the marked fields.');
  }
  if (e instanceof OpsError && e.code === 'not_found')
    return t('ops.problem.notFound', 'This business could not be found. It may have been closed.');
  if (e instanceof OpsError && e.code === 'unavailable')
    return t('ops.problem.actionsUnavailable', 'This server cannot do this right now. Try again later.');
  if (e instanceof OpsError && e.code === 'internal_error')
    return t(
      'ops.problem.actionIncomplete',
      'Not finished. Check the activity log before trying again; part of it may be done.',
    );
  return problemWords(e);
}

/** A field's error words from its code (fields of these panels). */
export function actionFieldWord(field: string, code: string): string {
  if (code === 'required')
    return field === 'acceptNotExported'
      ? t('ops.field.acceptAll', 'Tick each item to say you know it is not in the export.')
      : t('ops.field.required', 'Fill this in.');
  if (field === 'ticket') return t('ops.field.ticket', 'Use a ticket reference like OPS-1234.');
  if (field === 'code' && code === 'taken')
    return t('ops.field.planTaken', 'A plan with this code exists. Edit it instead.');
  if (field === 'code')
    return t('ops.field.planCode', 'Use lower-case letters, digits or underscores, like plan3.');
  if (field === 'days') return t('ops.field.days', 'Enter a whole number of days from 1 to 365.');
  if (field === 'phone') return t('ops.field.phone', 'Use the international form, like +971 4 555 0100.');
  if (field === 'sha256')
    return t('ops.field.sha256', 'Paste the 64-character SHA-256 the business admin sent.');
  if (field === 'adminMembershipId' || field === 'toBusinessId' || field === 'fromBusinessId')
    return t('ops.field.uuid', 'Paste the full id, like 0190…-…');
  if (code === 'below_min') return t('ops.field.belowMin', 'The highest must not be below the lowest.');
  if (code === 'not_whole_number') return t('ops.field.whole', 'Use a whole number.');
  if (code === 'value_outside_bounds' || code === 'override_out_of_bounds')
    return t('ops.field.outOfBounds', 'Keep it between the lowest and the highest.');
  if (code === 'not_overridable')
    return t('ops.field.notOverridable', 'This limit comes from the plan only.');
  return t('ops.field.invalid', 'Check this value.');
}

export type ReasonKind = 'plan' | 'planEdit' | 'state' | 'close' | 'move';

/** Reason codes offered on these panels (the server takes any lower-case code). */
export function actionReasons(kind: ReasonKind): { code: string; label: string }[] {
  const asked = { code: 'customer_request', label: t('ops.reason.customerRequest', 'The business asked') };
  const fix = { code: 'correction', label: t('ops.reason.correction', 'Correcting a mistake') };
  switch (kind) {
    case 'plan':
      return [
        asked,
        { code: 'plan_upgrade', label: t('ops.reason.planUpgrade', 'Moving to a bigger plan') },
        { code: 'plan_downgrade', label: t('ops.reason.planDowngrade', 'Moving to a smaller plan') },
        fix,
      ];
    case 'planEdit':
      return [
        { code: 'pricing_change', label: t('ops.reason.pricingChange', 'Pricing change') },
        { code: 'new_plan', label: t('ops.reason.newPlan', 'New plan') },
        fix,
      ];
    case 'state':
      return [
        { code: 'payment_missing', label: t('ops.reason.paymentMissing', 'Payment is missing') },
        { code: 'decision_due', label: t('ops.reason.decisionDue', 'Decision after the bundle ended') },
        { code: 'payment_received', label: t('ops.reason.paymentReceived', 'Payment received') },
        { code: 'restore_or_move', label: t('ops.reason.restoreOrMove', 'Restore or move') },
        asked,
        fix,
      ];
    case 'close':
      return [
        { code: 'customer_request', label: t('ops.reason.closeAsked', 'The business asked to close') },
        { code: 'contract_ended', label: t('ops.reason.contractEnded', 'The contract ended') },
        { code: 'payment_missing', label: t('ops.reason.paymentMissing', 'Payment is missing') },
      ];
    case 'move':
      return [
        asked,
        { code: 'restore_or_move', label: t('ops.reason.restoreOrMove', 'Restore or move') },
        fix,
      ];
  }
}
