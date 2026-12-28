import { t } from '@ops/lib/t';
import { useEffect } from 'react';

/** The tab title: the page's name and the console's, never a business or a person (PADR-102 point 8). */
export function useTitle(page: string): void {
  useEffect(() => {
    document.title = t('ops.title.page', '{page} · Operator console', { page });
  }, [page]);
}
