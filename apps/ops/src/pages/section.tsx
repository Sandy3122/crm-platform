// A console page from the menu. Each one shows its empty state until its task (M17-06 onward) builds it; a role that
// may not open it (a typed or old address) sees the no-permission state, never the page.

import { PageStates } from '@ops/components/page-states';
import { useTitle } from '@ops/lib/use-title';
import { canOpen, type MenuKey } from '@ops/nav/menu';
import { menuWords } from '@ops/nav/menu-words';
import { session } from '@ops/session/store';
import { useSyncExternalStore } from 'react';
import { Icon } from '@/components/ui/icon';

export function SectionPage({ section }: { section: MenuKey }) {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const words = menuWords(section);
  useTitle(words.label);
  const allowed = canOpen(me?.role, section);
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{words.label}</h1>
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
