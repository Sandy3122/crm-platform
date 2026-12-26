// The signed-in console: the menu on the start side (only the entries the operator's role may open, PADR-102 point 6),
// the page on the other. While the first GET /me runs the page area shows its skeleton; if it fails, the error state
// with Try again; with no session, the sign-in page. Nothing about the operator is shown but the role.

import { auth } from '@ops/api/ops';
import { IdleWatch } from '@ops/components/idle-warning';
import { PageStates } from '@ops/components/page-states';
import { useLocale } from '@ops/lib/display';
import { setLocale } from '@ops/lib/i18n';
import { t } from '@ops/lib/t';
import { menuFor, type OpsRole } from '@ops/nav/menu';
import { menuWords } from '@ops/nav/menu-words';
import { boot } from '@ops/session/boot';
import { session } from '@ops/session/store';
import { LogOut, Monitor, Moon, Settings2, Sun } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { Dialog } from 'react-aria-components';
import { Navigate, NavLink, Outlet } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { SegmentedControl, SegmentedItem } from '@/components/ui/segmented-control';
import { getStoredTheme, setTheme, subscribeTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';

function roleWords(role: OpsRole): string {
  if (role === 'owner') return t('ops.role.owner', 'Owner');
  if (role === 'support') return t('ops.role.support', 'Support');
  return t('ops.role.billing', 'Billing');
}

function DisplayChoices() {
  const theme = useSyncExternalStore(subscribeTheme, getStoredTheme, getStoredTheme);
  const locale = useLocale();
  return (
    <div className="flex flex-col gap-2">
      <SegmentedControl
        aria-label={t('ops.display.theme', 'Theme')}
        selectedKeys={[theme]}
        onSelectionChange={(keys) => {
          const next = [...keys][0];
          if (next === 'light' || next === 'dark' || next === 'system') setTheme(next);
        }}
        className="h-8 w-full"
      >
        <SegmentedItem
          id="light"
          aria-label={t('ops.display.light', 'Light')}
          className="min-w-0 flex-1 px-0"
        >
          <Icon icon={Sun} name="Sun" className="size-4" />
        </SegmentedItem>
        <SegmentedItem id="dark" aria-label={t('ops.display.dark', 'Dark')} className="min-w-0 flex-1 px-0">
          <Icon icon={Moon} name="Moon" className="size-4" />
        </SegmentedItem>
        <SegmentedItem
          id="system"
          aria-label={t('ops.display.system', 'Same as device')}
          className="min-w-0 flex-1 px-0"
        >
          <Icon icon={Monitor} name="Monitor" className="size-4" />
        </SegmentedItem>
      </SegmentedControl>
      <SegmentedControl
        aria-label={t('ops.display.language', 'Language')}
        selectedKeys={[locale]}
        onSelectionChange={(keys) => {
          const next = [...keys][0];
          if (next === 'en' || next === 'ar') void setLocale(next);
        }}
        className="h-8 w-full"
      >
        {/* each language is named in itself, so a person who cannot read the other one still finds theirs */}
        <SegmentedItem id="en" className="min-w-0 flex-1 px-0 text-[length:var(--text-sm)]">
          <span lang="en">English</span>
        </SegmentedItem>
        <SegmentedItem id="ar" className="min-w-0 flex-1 px-0 text-[length:var(--text-sm)]">
          <span lang="ar">العربية</span>
        </SegmentedItem>
      </SegmentedControl>
    </div>
  );
}

function Sidebar({ role }: { role: OpsRole }) {
  const [busy, setBusy] = useState(false);
  const signOut = async () => {
    setBusy(true);
    try {
      await auth.signOut();
    } catch {
      // the session is forgotten on this screen either way; the server ends it at its idle time at the latest
    }
    session.clear('signed_out');
  };
  return (
    <aside className="flex shrink-0 flex-col gap-4 border-b border-[var(--color-line)] bg-[var(--color-surface)] p-3 md:sticky md:top-0 md:h-dvh md:w-60 md:border-e md:border-b-0">
      <div className="flex items-center justify-between gap-2 px-2 pt-1">
        <p className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]">
          {t('ops.app.name', 'Operator console')}
        </p>
        <Badge variant="secondary" data-role={role}>
          {roleWords(role)}
        </Badge>
      </div>
      <nav aria-label={t('ops.menu.label', 'Console')} className="min-h-0 overflow-auto">
        <ul className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
          {menuFor(role).map((entry) => {
            const words = menuWords(entry.key);
            return (
              <li key={entry.key} className="shrink-0">
                <NavLink
                  to={entry.path}
                  end={entry.path === '/'}
                  className={({ isActive }) =>
                    cn(
                      'flex h-9 items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 text-[length:var(--text-base)] outline-none transition-controls duration-[var(--duration-fast)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
                      isActive
                        ? 'bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] font-semibold text-[var(--color-ink)]'
                        : 'text-[var(--color-muted)] hover:bg-[var(--color-canvas)] hover:text-[var(--color-ink)]',
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      <Icon
                        icon={words.icon}
                        name={entry.key}
                        className={cn('size-4 shrink-0', isActive && 'text-[var(--color-accent)]')}
                      />
                      <span>{words.label}</span>
                    </>
                  )}
                </NavLink>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="mt-auto hidden flex-col gap-3 border-t border-[var(--color-line)] pt-3 md:flex">
        <DisplayChoices />
        <Button variant="ghost" className="justify-start" onPress={signOut} isDisabled={busy}>
          <Icon icon={LogOut} name="LogOut" className="size-4 rtl:-scale-x-100" />
          {t('ops.signOut', 'Sign out')}
        </Button>
      </div>
      <div className="flex justify-end gap-1 md:hidden">
        {/* at phone width the display choices sit behind one button, next to Sign out */}
        <PopoverTrigger>
          <Button variant="ghost" size="sm">
            <Icon icon={Settings2} name="Settings2" className="size-4" />
            {t('ops.display.button', 'Display')}
          </Button>
          <Popover placement="bottom end" className="w-56 p-3">
            <Dialog aria-label={t('ops.display.title', 'Display')} className="outline-none">
              <DisplayChoices />
            </Dialog>
          </Popover>
        </PopoverTrigger>
        <Button variant="ghost" size="sm" onPress={signOut} isDisabled={busy}>
          <Icon icon={LogOut} name="LogOut" className="size-4 rtl:-scale-x-100" />
          {t('ops.signOut', 'Sign out')}
        </Button>
      </div>
    </aside>
  );
}

export function Layout() {
  const state = useSyncExternalStore(boot.subscribe, boot.get);
  const me = useSyncExternalStore(session.subscribe, session.get);

  if (state === 'checking') {
    return (
      <div className="flex min-h-dvh flex-col md:flex-row">
        <div className="hidden border-e border-[var(--color-line)] bg-[var(--color-surface)] md:block md:w-60" />
        <main className="min-w-0 flex-1 p-6">
          <PageStates state={{ kind: 'loading' }} />
        </main>
      </div>
    );
  }
  if (state === 'error') {
    return (
      <main className="mx-auto flex min-h-dvh max-w-lg items-center p-6">
        <PageStates
          state={{
            kind: 'error',
            description: t(
              'ops.boot.error',
              'We could not reach the console server. Check your connection and try again.',
            ),
            onRetry: () => void boot.run(),
          }}
        />
      </main>
    );
  }
  if (!me) return <Navigate to="/sign-in" replace />;
  return (
    <div className="flex min-h-dvh flex-col md:flex-row">
      {/* Shown only while it has keyboard focus: the first stop on every page, past the menu (WCAG 2.4.1), as in the
          staff UI's app shell. */}
      {/* biome-ignore lint/a11y/useValidAnchor: a skip link is a real in-page link; the handler only keeps "#main" out of the address bar and away from the router */}
      <a
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
        className="sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:start-2 focus-visible:top-2 focus-visible:z-50 focus-visible:rounded-[var(--radius-control)] focus-visible:bg-[var(--color-surface)] focus-visible:px-3 focus-visible:py-2 focus-visible:text-[length:var(--text-sm)] focus-visible:font-medium focus-visible:text-[color:var(--color-ink)] focus-visible:shadow-[var(--shadow-float)]"
      >
        {t('ops.skipToContent', 'Skip to content')}
      </a>
      <Sidebar role={me.role} />
      <main id="main" tabIndex={-1} className="min-w-0 flex-1 p-6 outline-none">
        <Outlet />
      </main>
      <IdleWatch />
    </div>
  );
}
