// The words of the "Try it" panel (M16-08e) that only the panel uses, so they load with it. What a try says about a Setup or a row
// is in try-notes.ts. Pure, no React: the sentences are made here so a test can read them.
import { ApiError, problemMessage } from '@/api/errors';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { bookingWord } from '../settings/attention-words';
import type { TryAnswer } from './try-notes';
import { recordWord } from './words';

const lead = (): string => recordWord('inquiry');

/** What a try cannot tell, one sentence for each code of the answer. A code this list does not know is said plainly, never hidden. */
export function notCheckedWords(code: TryAnswer['not_checked'][number] | string): string {
  switch (code) {
    case 'messages_checked_when_it_runs':
      return t(
        'try.notChecked.messages',
        'Messages: whether the customer has agreed to them, has opted out, or has had too many automated messages is checked only when the automation really runs.',
      );
    case 'changes_by_earlier_setups':
      return t(
        'try.notChecked.earlier',
        'Changes by earlier Setups: every Setup is judged on the {lead} as it is now, so what an earlier Setup would change is not counted.',
        { lead: lead() },
      );
    case 'already_running':
      return t(
        'try.notChecked.running',
        'A run that is already going: a Setup does not start again for a {lead} while its run is still going, and a try does not look at that.',
        { lead: lead() },
      );
    case 'step_guards':
      return t(
        'try.notChecked.guards',
        'The checks a step makes just before it acts, for example that the {booking} is still on, are not made.',
        { booking: lower(bookingWord()) },
      );
    default:
      return t('try.notChecked.other', 'Something else is not checked.');
  }
}

/** What went wrong with a try, as the panel shows it. */
export type TryProblem =
  | { kind: 'unsupported' }
  /** the unsaved work could not be saved as it is: the rows say what to fix */
  | { kind: 'fix' }
  | { kind: 'text'; text: string };

export const fixRowsWords = (): string =>
  t('try.fix', 'Fix the marked rows first. A try uses what is on this page.');

export const unsupportedWords = (): string =>
  t('try.unsupported', 'Try it works for {leads} for now. This automation starts from something else.', {
    leads: lower(entityLabel('inquiry', 'many')),
  });

export function tryProblem(error: unknown): TryProblem {
  // a try is refused while the business is in maintenance or suspended, on purpose: said calmly, nothing is wrong with the page
  if (error instanceof ApiError && error.code === 'tenant_maintenance')
    return {
      kind: 'text',
      text: t(
        'try.maintenance',
        'A try is paused during maintenance. Try again when the maintenance is over.',
      ),
    };
  if (error instanceof ApiError && error.code === 'tenant_suspended')
    return {
      kind: 'text',
      text: t('try.suspended', 'A try is paused while this workspace is suspended.'),
    };
  if (!(error instanceof ApiError))
    return {
      kind: 'text',
      text: t('try.offline', 'We could not reach the server. Check your connection and try again.'),
    };
  if (error.status === 400) {
    const has = (field: string, code: string) =>
      error.fieldErrors.some((f) => f.field === field && f.code === code);
    if (has('trigger_event', 'not_supported')) return { kind: 'unsupported' };
    if (has('version', 'not_published'))
      return {
        kind: 'text',
        text: t('try.notPublished', 'Nothing is published yet, so there is no live version to try.'),
      };
    return { kind: 'fix' };
  }
  if (error.status === 404)
    return {
      kind: 'text',
      text: t(
        'try.notFound',
        'We could not find this {lead}. It may not exist, or you may not have access to it. Choose another.',
        { lead: lead() },
      ),
    };
  if (error.status === 403)
    return { kind: 'text', text: t('try.forbidden', 'You are not allowed to try this automation.') };
  // the same sentence whether or not the server says when: "in a moment" is true either way
  if (error.status === 429)
    return {
      kind: 'text',
      text: t('try.tooMany', 'You tried many times in a minute. Try again in a moment.'),
    };
  return { kind: 'text', text: problemMessage(error) };
}
