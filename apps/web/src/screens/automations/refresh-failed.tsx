import { Button } from '@/components/ui/button';
import { t } from '@/records/t';

/** A read that failed after the page was already on the screen: what is on it is kept, and the person can read again. */
export function RefreshFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="status"
      data-refresh-failed=""
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--text-sm)] text-[var(--color-muted)]"
    >
      <span>
        {t(
          'builder.refreshFailed',
          'We could not refresh this page just now. What is on it is kept, and it may be out of date.',
        )}
      </span>
      <Button variant="outline" size="sm" onPress={onRetry}>
        {t('builder.refreshFailed.retry', 'Try again')}
      </Button>
    </div>
  );
}
