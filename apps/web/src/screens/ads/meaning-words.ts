// The words of the page Meaning of values (M16-07, A3a). Every sentence goes through the i18n layer. The codes the API sends
// (`looks_personal`, `value_ignored`, `field_archived`, `option_archived`, and the refusals of a field) are never shown on
// their own: each is told in plain words. Apart from the React files so a plain-node test can load them. A business is
// "business", a record is a word of the business (entityLabel), never "clinic" or "patient".
import type { ApiError } from '@/api/errors';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { sourceLabel } from '../lead/shared';
import type { Category, MapMatch, RuleMatch } from './meaning-rules';
import { isolate, personalNameWarning, websiteRefusal } from './words';

export const leadsWord = (): string => lower(entityLabel('inquiry', 'many'));
/** the business's own word, as it starts a sentence or a label */
export const leadsTitle = (): string => entityLabel('inquiry', 'many');
/** "Lead source", with the business's own word for a lead */
export const sourceTitle = (): string =>
  t('ads.meaning.rules.title', '{lead} source', { lead: entityLabel('inquiry', 'one') });

export const pageTitle = (): string => t('ads.meaning.title', 'Meaning of values');
export const pageDescription = (): string =>
  t(
    'ads.meaning.description',
    'Say what a value in a web address stands for. This works for new {leads} from now on. {Leads} you already have are not changed.',
    { leads: leadsWord(), Leads: leadsTitle() },
  );

/* ---- a meaning ---- */

export const matchName = (match: RuleMatch): string =>
  match === 'exact'
    ? t('ads.meaning.match.exact', 'is exactly')
    : match === 'starts_with'
      ? t('ads.meaning.match.starts', 'starts with')
      : t('ads.meaning.match.present', 'is there');

/** "When utm_campaign starts with gimplant, set Product to Implants". A field or an option that is gone is said so. */
export function mapSentence(m: {
  url_name: string;
  match: MapMatch;
  pattern: string;
  field: string | null;
  option: string | null;
}): string {
  const field = m.field === null ? null : isolate(m.field);
  const action =
    field === null
      ? t('ads.meaning.act.noField', 'set a field that is no longer available')
      : m.option === null
        ? t('ads.meaning.act.noOption', 'set {field} to an option that is no longer available', { field })
        : t('ads.meaning.act.set', 'set {field} to {option}', { field, option: isolate(m.option) });
  const v = { name: isolate(m.url_name), text: isolate(m.pattern), action };
  return m.match === 'exact'
    ? t('ads.meaning.map.exact', 'When {name} is exactly {text}, {action}.', v)
    : t('ads.meaning.map.starts', 'When {name} starts with {text}, {action}.', v);
}

/** "When utm_source is exactly google, the source is Google Ads". */
export function ruleSentence(r: {
  url_name: string;
  match: RuleMatch;
  pattern: string | null;
  category: Category;
}): string {
  const v = { name: isolate(r.url_name), text: isolate(r.pattern ?? ''), category: categoryName(r.category) };
  return r.match === 'present'
    ? t('ads.meaning.rule.present', 'When {name} is there, the source is {category}.', v)
    : r.match === 'exact'
      ? t('ads.meaning.rule.exact', 'When {name} is exactly {text}, the source is {category}.', v)
      : t('ads.meaning.rule.starts', 'When {name} starts with {text}, the source is {category}.', v);
}

export const categoryName = (category: Category): string => sourceLabel(category);

/** A warning of a saved meaning or rule, in words. It never stops anything. */
export function warningWords(code: string): string {
  switch (code) {
    case 'looks_personal':
      return t('ads.meaning.warn.personal', 'This looks like an e-mail address or a phone number.');
    case 'value_ignored':
      return t('ads.meaning.warn.ignored', 'This URL value is ignored, so this does nothing now.');
    case 'field_archived':
      return t('ads.meaning.warn.field', 'The field was archived. Choose another field.');
    case 'option_archived':
      return t('ads.meaning.warn.option', 'The option was retired. Choose another option.');
    default:
      return personalNameWarning();
  }
}

/* ---- the form ---- */

const REQUIRED: Record<string, () => string> = {
  url_name: () => t('ads.meaning.field.nameRequired', 'Choose a URL value.'),
  pattern: () => t('ads.meaning.field.patternRequired', 'Enter the text to look for.'),
  field_id: () => t('ads.meaning.field.fieldRequired', 'Choose a field.'),
  option_id: () => t('ads.meaning.field.optionRequired', 'Choose an option.'),
  category: () => t('ads.meaning.field.categoryRequired', 'Choose a source.'),
};

/** What the form's own check found, in words, under its field. */
export function problemWords(field: string, code: string): string {
  if (field === 'pattern' && code === 'long')
    return t('ads.meaning.field.patternLong', 'Use 500 characters or fewer.');
  if (code === 'present_only')
    return t('ads.meaning.field.presentOnly', 'A click id can only be checked for being there.');
  return (REQUIRED[field] ?? REQUIRED.pattern)?.() ?? '';
}

/** The server's own words for a code on a field, placed under that field (null: the shared words). */
export function meaningFieldWords(field: string, code: string): string | null {
  switch (`${field}/${code}`) {
    case 'url_name/click_id_not_mappable':
      return t(
        'ads.meaning.field.clickId',
        'A click id cannot get a meaning. It is used only to report results back to the ad platform.',
      );
    case 'url_name/present_only':
      return problemWords('match', 'present_only');
    case 'url_name/limit':
      return t('ads.meaning.field.limit', 'You have reached the limit. Delete one to add another.');
    case 'url_name/taken':
      return t('ads.meaning.field.taken', 'This is already in your list.');
    case 'field_id/not_active':
      return warningWords('field_archived');
    case 'field_id/not_choice':
    case 'field_id/not_filterable':
    case 'field_id/restricted':
    case 'field_id/unique':
    case 'field_id/external_owner':
      return t('ads.meaning.field.notSettable', 'A web address cannot set this field. Choose another field.');
    case 'option_id/retired':
      return warningWords('option_archived');
    case 'option_id/unknown':
      return t('ads.meaning.field.optionUnknown', 'Choose an option of this field.');
    case 'ids/invalid':
      return t('ads.meaning.order.changed', 'The list changed. Please order it again.');
    default:
      return code === 'invalid' && field in REQUIRED
        ? t('ads.meaning.field.invalid', 'This cannot be used. Check it and try again.')
        : null;
  }
}

/** The words of a refusal the shared ones do not cover (null: the shared words). */
export function meaningRefusal(error: ApiError): string | null {
  // the list is read again behind this message, but it does not say so: it says only what is known
  if (error.status === 404)
    return t('ads.meaning.error.gone', 'This could not be found. It may have been changed or deleted.');
  // the same words as the other Ads pages
  if (error.status === 412) return websiteRefusal(error);
  return null;
}

/** Ordering: another person added or removed a row, so the ids no longer match the list. */
export const orderRefusal = (error: ApiError): string | null =>
  error.status === 404 ? meaningFieldWords('ids', 'invalid') : null;

/** Said once after a move: where the row is now. */
export const movedWords = (place: number, count: number): string =>
  t('ads.meaning.order.moved', 'Moved to place {place} of {count}.', { place, count });

/** After a save: "Saved." and the first warning when there is one (the row says it too). */
export function savedToast(warnings: readonly string[]): string {
  const first = warnings[0];
  return first
    ? t('ads.meaning.toast.warn', 'Saved. {warning}', { warning: warningWords(first) })
    : t('ads.meaning.saved', 'Saved.');
}

/** The sheet is open on a row that somebody else deleted or changed to another URL value. What was typed stays. */
export const goneNote = (): string =>
  t(
    'ads.meaning.sheet.gone',
    'Somebody deleted this while you were editing. What you typed is still here. Copy what you need, then close.',
  );
export const alreadyDeleted = (): string => t('ads.meaning.alreadyDeleted', 'Already deleted.');
export const archivedFieldNote = (): string =>
  t('ads.meaning.archivedField', 'Archived field. Choose another field.');
export const clearSearchNote = (): string =>
  t('ads.meaning.clearSearch', 'Clear the search to change the order.');
export const noFieldsNote = (): string =>
  t(
    'ads.meaning.noFields',
    'No field can be set from a web address yet. Use a choice field that can be filtered.',
  );
