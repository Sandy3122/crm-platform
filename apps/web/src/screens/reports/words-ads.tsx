// The words of the ads, lost-leads and activity sections (M7-18). Ids look like `reports.<part>.<name>`; the English
// text is the fallback until the catalogues are extracted (records/t.ts). Record words (Lead) come in as
// {placeholders} from the tenant's own labels. An id or a code is wrapped in <bdi> where it sits inside text.
import type { ReactNode } from 'react';
import { num, t } from '@/records/t';
import type { LostWhy, Origin } from './rows-ads';

/* ---- where leads came from (ads) ---- */

/** A level of the ad (campaign, ad set, ad) that the lead did not carry. */
export const levelNotKnownWord = (): string => t('reports.ads.notKnown', 'Not known');

/** A lead that no ad tagged. */
export const untaggedWord = (): string => t('reports.ads.untagged', 'Organic or untagged');

/* ---- lost leads ---- */

/**
 * The tenant's label for a reason when the lookup knows its code; otherwise the code as it is, in its own direction.
 * A workflow reads "Closed by a workflow (version 3)": its id is never shown. Neither (or both): "No reason recorded".
 */
export function lostWhyWord(why: LostWhy, labelOfKey: (key: string) => string | undefined): ReactNode {
  switch (why.kind) {
    case 'reason':
      return labelOfKey(why.key) ?? <bdi>{why.key}</bdi>;
    case 'workflow':
      return t('reports.lost.workflow', 'Closed by a workflow (version {version})', {
        version: num(why.version),
      });
    case 'unknown':
      return t('reports.lost.unknown', 'No reason recorded');
  }
}

/* ---- what was done, and who started it ---- */

/** Who started a change; an origin this version does not know reads "Other", never its code. */
export function activityOriginWord(origin: Origin): string {
  switch (origin) {
    case 'user':
      return t('reports.origin.user', 'Staff');
    case 'integration':
      return t('reports.origin.integration', 'Integration');
    case 'automation':
      return t('reports.origin.automation', 'Automation');
    case 'assistant':
      return t('reports.origin.assistant', 'Assistant');
    case 'sync':
      return t('reports.origin.sync', 'Sync');
    case 'system':
      return t('reports.origin.system', 'System');
    case 'import':
      return t('reports.origin.import', 'Import');
    case 'migration':
      return t('reports.origin.migration', 'Migration');
    case 'restore':
      return t('reports.origin.restore', 'Restore');
    case 'other':
      return t('reports.origin.other', 'Other');
  }
}
