// How a Lead or a Deal was closed: the API's `outcome_reason` (explicit, inactivity, automation) in words.
// It is a category, not a free note, so it is a closed set with a fallback for a value added to the API later.
import { codeLabel } from '../lib/code-label';
import { t } from './t';

export function closeReasonLabel(reason: string): string {
  switch (reason) {
    case 'explicit':
      return t('records.closedBy.person', 'A person');
    case 'inactivity':
      return t('records.closedBy.inactivity', 'Inactivity');
    case 'automation':
      return t('records.closedBy.automation', 'Automation');
    default:
      return codeLabel(reason);
  }
}

export const closedByLabel = (): string => t('records.closedBy', 'Closed by');
