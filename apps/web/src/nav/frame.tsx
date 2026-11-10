// The frame around every routed screen (the AppLayout > ModuleLayout > PageLayout > Tab content layers of the
// owner's spec, TASKS-UI0.md:164-202): breadcrumbs from the config, then, on a record, the tab strip. The
// screen itself is the child and brings its own heading and designed states. Everything here comes from the
// one navigation config; nothing is read from a record, so no personal data can reach a crumb or a tab.
import { SearchX } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, NavLink, useLocation, useParams } from 'react-router';
import { RecordBreadcrumbs } from '@/components/patterns/record-page';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { breadcrumbs, NAV, type NavItem } from './config';
import type { Msg } from './entities';
import { label, msg } from './labels';

const FOCUS =
  'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';

export function ScreenFrame({ item, children }: { item: NavItem; children: ReactNode }) {
  const { pathname } = useLocation();
  const crumbs = breadcrumbs(pathname, NAV).map((c) => ({ label: label(c.label), to: c.to }));
  return (
    <div className="flex min-h-full flex-col">
      {crumbs.length > 1 ? (
        <div className="px-6 pt-4">
          <RecordBreadcrumbs items={crumbs} />
        </div>
      ) : null}
      <TabStrip item={item} />
      {children}
    </div>
  );
}

/** The views of one record, each a real route: `/contacts/:id`, `/contacts/:id/deals`, ... */
function TabStrip({ item }: { item: NavItem }) {
  const { id } = useParams();
  if (!id || !item.recordLabel || !item.tabs || item.tabs.length < 2) return null;
  const base = `/${item.path}/${id}`;
  return (
    <nav
      aria-label={msg({ id: 'nav.tabs', message: 'Sections of this record' })}
      className="mt-2 border-b border-[var(--color-line)] px-6"
    >
      <ul className="flex gap-x-1 overflow-x-auto">
        {item.tabs.map((tab) => (
          <li key={tab.id} className="shrink-0">
            <NavLink
              to={tab.path === '' ? base : `${base}/${tab.path}`}
              end
              className={({ isActive }) =>
                cn(
                  '-mb-px flex h-10 items-center whitespace-nowrap border-b-2 px-3 text-[length:var(--text-sm)] font-medium transition-colors duration-[var(--duration-fast)]',
                  FOCUS,
                  isActive
                    ? 'border-[var(--color-accent)] text-[var(--color-ink)]'
                    : 'border-transparent text-[var(--color-muted)] hover:text-[var(--color-ink)]',
                )
              }
            >
              {label(tab.label)}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** A screen the config knows about but nobody has built yet: honest, with its title, never blank. */
export function ComingSoon({ title }: { title: Msg[] }) {
  return (
    <div className="p-6">
      <h1 className="text-[length:var(--text-xl)] font-semibold text-[var(--color-ink)]">
        {title.map(label).join(' · ')}
      </h1>
      <p className="mt-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {msg({ id: 'screen.comingSoon', message: 'This screen is not built yet.' })}
      </p>
    </div>
  );
}

/** An address that matches nothing in the config. The path is never shown (it could carry anything). */
export function NotFoundPage() {
  return (
    <div className="p-6">
      <EmptyState data-state="not-found">
        <EmptyStateIcon>
          <Icon icon={SearchX} name="SearchX" />
        </EmptyStateIcon>
        <EmptyStateTitle>
          {msg({ id: 'screen.notFound.title', message: 'This page does not exist' })}
        </EmptyStateTitle>
        <EmptyStateDescription>
          {msg({
            id: 'screen.notFound.description',
            message: 'The address may be wrong, or the page may have moved.',
          })}
        </EmptyStateDescription>
        <Link
          to="/today"
          className={cn('rounded-[var(--radius-control)] text-[var(--color-accent)] underline', FOCUS)}
        >
          {msg({ id: 'screen.notFound.action', message: 'Go to Today' })}
        </Link>
      </EmptyState>
    </div>
  );
}
