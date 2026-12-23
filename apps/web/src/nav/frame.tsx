// The frame around every routed screen (the AppLayout > ModuleLayout > PageLayout > Tab content layers of the
// owner's spec, TASKS-UI0.md:164-202): breadcrumbs from the config, then, on a record, the tab strip. The
// screen itself is the child and brings its own heading and designed states. Everything here comes from the
// one navigation config; nothing is read from a record, so no personal data can reach a crumb or a tab.
import { SearchX } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, NavLink, useLocation, useParams, useSearchParams } from 'react-router';
import { SubNav } from '@/components/layout/sidebar';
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

/** A page that shows one item in place (`?endpoint=<id>`, `?client=<id>`, an id and nothing else). */
const IN_PLACE = ['endpoint', 'client'];
const ITEM_CRUMB: Msg = { id: 'nav.crumb.item', message: 'Details' };

export function ScreenFrame({ item, children }: { item: NavItem; children: ReactNode }) {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const crumbs = breadcrumbs(pathname, NAV).map((c) => ({ label: label(c.label), to: c.to }));
  // with one item open, the page's crumb is the way back to its list, and the item is a plain "Details" (never its name)
  const last = crumbs[crumbs.length - 1];
  if (last && crumbs.length > 1 && IN_PLACE.some((p) => params.has(p))) {
    last.to = pathname;
    crumbs.push({ label: msg(ITEM_CRUMB), to: undefined });
  }
  const body = (
    <div className="flex min-h-full min-w-0 flex-1 flex-col">
      {crumbs.length > 1 ? (
        <div className="px-6 pt-4">
          <RecordBreadcrumbs items={crumbs} />
        </div>
      ) : null}
      <TabStrip item={item} />
      {children}
    </div>
  );
  // A module with `subNav: 'sidebar'` (Settings) shows its groups and pages as a panel beside the screen, the way
  // a settings area is read: all the groups at once, the open page marked.
  // (a page's route is framed with its own item, so the module is found from the first segment of the address)
  const owner = NAV.find((m) => m.path === pathname.split('/')[1]);
  if (owner?.subNav === 'sidebar' && owner.children?.length) {
    return (
      // the top bar is 3rem: the panel runs the full height of the window even on a short page
      <div className="flex min-h-[calc(100dvh-3rem)]">
        <SettingsNav item={owner} />
        {body}
      </div>
    );
  }
  return body;
}

/** The pages of a module as a secondary panel (desktop; on a phone the More sheet lists the same pages). */
function SettingsNav({ item }: { item: NavItem }) {
  return (
    <nav
      aria-label={label(item.label)}
      className="hidden w-60 shrink-0 border-e border-[var(--color-line)] bg-[var(--color-surface)] md:block"
    >
      <div className="sticky top-0 max-h-[calc(100dvh-3rem)] overflow-y-auto px-2 py-4">
        <h2 className="px-2.5 pb-2 text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
          {label(item.label)}
        </h2>
        <SubNav items={item.children ?? []} base={`/${item.path}`} depth={0} />
      </div>
    </nav>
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
