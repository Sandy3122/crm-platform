// The words of the Unite "Needs attention" queue (M3-13): what happened for each kind, the buttons, and how a resolved
// item reads. The record word ("booking") is a tenant's to rename, so no message spells it out: it comes in as a
// {placeholder} (records/words.test.ts). Plain words, no names or PINs (the items carry ids and codes only).
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import type { Kind, Resolution, ResolutionShown, TabId } from './attention-rules';

export const bookingWord = (): string => lower(entityLabel('booking', 'one'));
export const bookingsWord = (): string => lower(entityLabel('booking', 'many'));

export function tabWord(tab: TabId): string {
  switch (tab) {
    case 'all':
      return t('attention.tab.all', 'All Unite items');
    case 'missing':
      return t('attention.tab.missing', 'Missing in Unite');
    case 'decision':
      return t('attention.tab.decision', 'Needs a decision');
    case 'rebooking':
      return t('attention.tab.rebooking', 'Possible rebooking');
    case 'unknown':
      return t('attention.tab.unknown', 'Unknown status');
    case 'other':
      return t('attention.tab.other', 'Other');
  }
}

/** The short name of a kind, the heading of its row. */
export function kindTitle(kind: Kind): string {
  switch (kind) {
    case 'missing':
      return t('attention.kind.missing', 'Missing in Unite');
    case 'needs_attention':
      return t('attention.kind.needsAttention', 'Needs attention');
    case 'operation_conflict':
      return t('attention.kind.operationConflict', 'Change clashed with Unite');
    case 'operation_unknown':
      return t('attention.kind.operationUnknown', 'Change may not have reached Unite');
    case 'possible_rebooking':
      return t('attention.kind.possibleRebooking', 'Possible rebooking');
    case 'unknown_status':
      return t('attention.kind.unknownStatus', 'Unknown status');
    case 'bad_time':
      return t('attention.kind.badTime', 'Time could not be read');
    case 'no_pin':
      return t('attention.kind.noPin', 'No PIN in Unite');
    case 'erased_patient':
      return t('attention.kind.erasedPatient', 'Erased person in Unite');
    case 'reopened':
      return t('attention.kind.reopened', 'Reopened in Unite');
    case 'attendance_reverted':
      return t('attention.kind.attendanceReverted', 'Attendance changed back');
  }
}

/** What happened, in one sentence. The record words come in as placeholders: a tenant can rename them. */
export function kindSays(kind: Kind): string {
  const booking = bookingWord();
  switch (kind) {
    case 'missing':
      return t('attention.says.missing', 'Unite no longer lists this {booking}, but it is still here.', {
        booking,
      });
    case 'needs_attention':
      return t(
        'attention.says.needsAttention',
        'Unite and the CRM disagree about this {booking}. Check it and decide.',
        { booking },
      );
    case 'operation_conflict':
      return t(
        'attention.says.operationConflict',
        'A change made here clashed with a change made in Unite. Check which one should stand.',
      );
    case 'operation_unknown':
      return t(
        'attention.says.operationUnknown',
        'A change made here may not have reached Unite. Check the {booking} in Unite.',
        { booking },
      );
    case 'possible_rebooking':
      return t(
        'attention.says.possibleRebooking',
        'A {booking} was cancelled and a new one appeared in Unite. It may be the same visit, moved.',
        { booking },
      );
    case 'unknown_status':
      return t('attention.says.unknownStatus', 'Unite sent a status this CRM does not know yet.');
    case 'bad_time':
      return t('attention.says.badTime', 'Unite sent a time for this {booking} that could not be read.', {
        booking,
      });
    case 'no_pin':
      return t(
        'attention.says.noPin',
        'This {booking} has no PIN in Unite, so it cannot be matched to a person.',
        { booking },
      );
    case 'erased_patient':
      return t(
        'attention.says.erasedPatient',
        'Unite has a new {booking} for a phone number that belonged to an erased person. Nothing was added here.',
        { booking },
      );
    case 'reopened':
      return t('attention.says.reopened', 'This {booking} was reopened in Unite after it was closed here.', {
        booking,
      });
    case 'attendance_reverted':
      return t(
        'attention.says.attendanceReverted',
        'Attendance for this {booking} was changed back in Unite.',
        { booking },
      );
  }
}

type Titled = { kind: Kind; after_restore?: string };

/** The heading of an item. A first sync after a restore says so; a value this client does not know falls back to the kind. */
export function itemTitle(item: Titled): string {
  const booking = bookingWord();
  if (item.after_restore === 'new')
    return t('attention.kind.afterRestoreNew', 'New {booking} found after a restore', { booking });
  if (item.after_restore === 'changed')
    return t('attention.kind.afterRestoreChanged', 'Changed {booking} found after a restore', { booking });
  return kindTitle(item.kind);
}

/** What the item says. After a restore nobody was told of the change, so a person has to. A clash of two changes stays visible. */
export function itemSays(item: Titled): string {
  if (item.after_restore === 'conflict_new' || item.after_restore === 'conflict_changed') {
    const found = item.after_restore === 'conflict_new' ? 'new' : 'changed';
    return `${kindSays(item.kind)} ${itemSays({ ...item, after_restore: found })}`;
  }
  const booking = bookingWord();
  if (item.after_restore === 'new')
    return t(
      'attention.says.afterRestoreNew',
      'This {booking} was found in Unite after the clinic was restored. No message was sent, and at least one reminder could not be set up. Call the person.',
      { booking },
    );
  if (item.after_restore === 'changed')
    return t(
      'attention.says.afterRestoreChanged',
      'This {booking} is different in Unite from the restored copy. No message was sent. Check it, and call the person if they may not know.',
      { booking },
    );
  return kindSays(item.kind);
}

/** The button that resolves an item with this resolution, for this kind. */
export function actionLabel(kind: Kind, resolution: Resolution): string {
  switch (resolution) {
    case 'confirmed_gone':
      return t('attention.action.gone', 'It is gone in Unite');
    case 'linked':
      return t('attention.action.linked', 'Same visit, moved');
    case 'dismissed':
      if (kind === 'missing' || kind === 'needs_attention') return t('attention.action.keep', 'Keep it');
      if (kind === 'possible_rebooking') return t('attention.action.notSame', 'Not the same visit');
      return t('attention.action.seen', 'Mark as seen');
  }
}

/** What a resolved item says was decided. `restored` and `retried` are set by the system, never by this screen. */
export function resolvedWord(kind: Kind, resolution: ResolutionShown | null): string {
  switch (resolution) {
    case 'confirmed_gone':
      return goneDone();
    case 'linked':
      return t('attention.resolved.linked', 'Marked as the same visit, moved');
    case 'dismissed':
      if (kind === 'missing' || kind === 'needs_attention')
        return t('attention.resolved.keep', 'Kept as it is');
      if (kind === 'possible_rebooking')
        return t('attention.resolved.notSame', 'Marked as not the same visit');
      return t('attention.resolved.seen', 'Marked as seen');
    case 'restored':
      return t('attention.resolved.restored', 'Unite listed it again; closed automatically.');
    case 'retried':
      return t('attention.resolved.retried', 'The change was sent to Unite again; closed automatically.');
    default:
      return t('attention.resolved.unknown', 'Resolved');
  }
}

/** The confirm dialog of "It is gone in Unite": it says what happens in the CRM and what does not happen in Unite. */
export const goneTitle = (): string =>
  t('attention.gone.title', 'Cancel this {booking} because it is gone in Unite?', { booking: bookingWord() });
export const goneDescription = (): string =>
  t(
    'attention.gone.description',
    'If the {booking} is still booked here, it is cancelled with the reason “cancelled in an external system”. Nothing is changed in Unite. This cannot be undone here.',
    { booking: bookingWord() },
  );
export const goneConfirm = (): string =>
  t('attention.gone.confirm', 'Cancel {booking}', { booking: bookingWord() });
export const gonePending = (): string => t('attention.gone.pending', 'Cancelling…');
export const goneKeep = (): string => t('attention.gone.keep', 'Keep {booking}', { booking: bookingWord() });

/** What the CRM did after "It is gone in Unite": the toast and the resolved row say the same. */
export const goneDone = (): string =>
  t(
    'attention.done.gone',
    'Marked as gone in Unite. The {booking} is cancelled here if it was still booked.',
    { booking: bookingWord() },
  );
