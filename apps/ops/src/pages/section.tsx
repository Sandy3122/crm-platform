// A console page from the menu. Each one shows its empty state until its task (M17-06 onward) builds it; a role that
// may not open it (a typed or old address) sees the no-permission state, never the page.

import { PageStates } from '@ops/components/page-states';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen, type MenuKey } from '@ops/nav/menu';
import { menuWords } from '@ops/nav/menu-words';
import { session } from '@ops/session/store';
import { useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { Icon } from '@/components/ui/icon';

export function SectionPage({ section }: { section: MenuKey }) {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const words = menuWords(section);
  useTitle(words.label);
  const allowed = canOpen(me?.role, section);
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{words.label}</h1>
      {allowed && section === 'platform' ? (
        // M17-08: the plan editor is the first Platform tool; the rest of the page comes with its own task
        <Link
          to="/platform/plans"
          className="self-start text-[var(--color-accent)] underline-offset-4 hover:underline"
        >
          {t('ops.plans.open', 'Plans and limits')}
        </Link>
      ) : null}
      <PageStates
        state={
          allowed
            ? {
                kind: 'empty',
                title: words.emptyTitle,
                description: words.emptyDescription,
                icon: <Icon icon={words.icon} name={section} />,
              }
            : { kind: 'forbidden' }
        }
      />
    </div>
  );
}
