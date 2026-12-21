import { Outlet } from 'react-router';
import { ErrorBoundary } from '@/components/error-boundary';
import { t } from '@/records/t';
import { CommandPalette, useCommandPalette } from './command-palette';
import { PolicyHoldDialog } from './policy-hold-dialog';
import { BottomBar, Sidebar } from './sidebar';
import { TopBar } from './top-bar';

export function AppShell() {
  const { open, setOpen } = useCommandPalette();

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
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main
          id="main"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrolling region must be focusable so a keyboard user can scroll a long page that has nothing else to focus (WCAG 2.1.1, axe scrollable-region-focusable)
          tabIndex={0}
          className="flex-1 overflow-y-auto [scrollbar-gutter:stable] pb-16 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus)] md:pb-0"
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
