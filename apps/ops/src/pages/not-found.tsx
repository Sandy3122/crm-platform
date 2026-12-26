import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { Link } from 'react-router';
import {
  EmptyState,
  EmptyStateAction,
  EmptyStateDescription,
  EmptyStateTitle,
} from '@/components/ui/empty-state';

export function NotFoundPage() {
  useTitle(t('ops.notFound.title', 'Page not found'));
  return (
    <EmptyState data-state="not-found">
      <EmptyStateTitle>{t('ops.notFound.title', 'Page not found')}</EmptyStateTitle>
      <EmptyStateDescription>
        {t('ops.notFound.description', 'This address is not a page of the console.')}
      </EmptyStateDescription>
      <EmptyStateAction>
        <Link to="/" className="font-medium text-[var(--color-accent)] underline underline-offset-4">
          {t('ops.notFound.home', 'Go to Home')}
        </Link>
      </EmptyStateAction>
    </EmptyState>
  );
}
