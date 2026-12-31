import { useEffect } from 'react';
import { Outlet } from 'react-router';
import { loadSession } from '@/api/auth';
import { useSession } from '@/api/session';
import { maintenanceRecheckSeconds, useSandbox, useStanding } from '@/api/standing';
import { ErrorBoundary } from '@/components/error-boundary';
import {
  MaintenanceBanner,
  OperatorViewBanner,
  SandboxBanner,
  SuspendedTenantBanner,
} from '@/components/patterns/states';
import { t } from '@/records/t';
import { CommandPalette, useCommandPalette } from './command-palette';
import { PlatformNotices } from './platform-notices';
import { PolicyHoldDialog } from './policy-hold-dialog';
import { BottomBar, Sidebar } from './sidebar';
import { TopBar } from './top-bar';

export function AppShell() {
  const { open, setOpen } = useCommandPalette();
  // a workspace that is suspended or in maintenance says so on every page, above the content (M11-16)
  const session = useSession();
  const standing = useStanding();
  const sandbox = useSandbox();
  // While in maintenance, ask the server once after Retry-After whether it is over. One timer, cleared on unmount; a
  // session that still says maintenance is a new session object, so the effect arms it once more. No loop otherwise.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `session` is read only to re-arm after each session read
  useEffect(() => {
    if (standing !== 'maintenance') return;
    const timer = window.setTimeout(
      () => void loadSession().catch(() => undefined),
      maintenanceRecheckSeconds() * 1000,
    );
    return () => window.clearTimeout(timer);
  }, [standing, session]);

  return (
    <div className="flex h-dvh flex-col bg-[var(--color-canvas)]">
      {/* Shown only while it has keyboard focus: the first stop on every page, past the top bar and the menu (WCAG 2.4.1). */}
      {/* biome-ignore lint/a11y/useValidAnchor: a skip link is a real in-page link; the handler only keeps "#main" out of the address bar and away from the router */}
      <a
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
        className="sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:start-2 focus-visible:top-2 focus-visible:z-50 focus-visible:rounded-[var(--radius-control)] focus-visible:bg-[var(--color-surface)] focus-visible:px-3 focus-visible:py-2 focus-visible:text-[length:var(--text-sm)] focus-visible:font-medium focus-visible:text-[color:var(--color-ink)] focus-visible:shadow-[var(--shadow-float)]"
      >
        {t('shell.skipToContent', 'Skip to content')}
      </a>
      <TopBar onCommandPaletteOpen={() => setOpen(true)} />
      {/* M17-16/17: the live region is always mounted, so its content is announced when an operator view starts */}
      <div role="status" aria-live="polite">
        {session?.operatorView ? (
          <OperatorViewBanner kind={session.operatorView} expiresAt={session.expiresAt} />
        ) : null}
      </div>
      {sandbox ? <SandboxBanner /> : null}
      {standing === 'suspended' ? <SuspendedTenantBanner /> : null}
      {standing === 'maintenance' ? <MaintenanceBanner /> : null}
      {/* M17-22: the platform team's notices for this business (always mounted: its live region announces them) */}
      <PlatformNotices />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main
          id="main"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrolling region must be focusable so a keyboard user can scroll a long page that has nothing else to focus (WCAG 2.1.1, axe scrollable-region-focusable)
          tabIndex={0}
          // `relative`: the scrolling box must be the containing block of every absolutely placed child (the visually hidden
          // text of a radio or a checkbox is one). Without it those escape the clip and grow the window's own scroll, so the
          // whole page scrolled and the menu ended before the bottom of the window.
          className="relative min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] pb-16 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus)] md:pb-0"
        >
          <ErrorBoundary>
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>
      <BottomBar />
      <CommandPalette open={open} onOpenChange={setOpen} />
      <PolicyHoldDialog />
    </div>
  );
}
