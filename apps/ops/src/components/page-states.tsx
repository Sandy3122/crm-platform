// The four designed states of a console page (docs/ui/DESIGN_SYSTEM.md section 5), built from the staff UI's own state
// components so both apps look and read the same: loading (a skeleton in the page's layout), empty (what the place is
// for), error (what happened, with Try again) and no permission (a role that may not open the page).

import { t } from '@ops/lib/t';
import type { ReactNode } from 'react';
import { ErrorState, LoadingState, NotPermittedState } from '@/components/patterns/states';
import { EmptyState, EmptyStateDescription, EmptyStateIcon } from '@/components/ui/empty-state';

/** The look of the kit's EmptyStateTitle, at the heading level the console's page needs. */
export const EMPTY_TITLE = 'text-lg font-semibold text-[var(--color-ink)]';

export type PageState =
  | { kind: 'loading' }
  | { kind: 'empty'; title: string; description: string; icon: ReactNode }
  | { kind: 'error'; description?: string; onRetry?: () => void }
  | { kind: 'forbidden' };

export function PageStates({ state }: { state: PageState }) {
  switch (state.kind) {
    case 'loading':
      return <LoadingState variant="table" rows={6} />;
    case 'empty':
      return (
        <EmptyState data-state="empty">
          <EmptyStateIcon>{state.icon}</EmptyStateIcon>
          {/* the page's h1 is above, so the state's title is the next level (the kit's title is an h3) */}
          <h2 className={EMPTY_TITLE}>{state.title}</h2>
          <EmptyStateDescription>{state.description}</EmptyStateDescription>
        </EmptyState>
      );
    case 'error':
      return (
        <ErrorState
          title={t('ops.state.error.title', 'This page could not be loaded')}
          description={
            state.description ?? t('ops.state.error.description', 'Check your connection and try again.')
          }
          onRetry={state.onRetry}
        />
      );
    case 'forbidden':
      return (
        <NotPermittedState
          description={t(
            'ops.state.forbidden.description',
            'Your role does not include this page. An owner can change your role in Our team.',
          )}
        />
      );
  }
}
