import { Outlet } from 'react-router';
import { ErrorBoundary } from '@/components/error-boundary';
import { CommandPalette, useCommandPalette } from './command-palette';
import { BottomBar, Sidebar } from './sidebar';
import { TopBar } from './top-bar';

export function AppShell() {
  const { open, setOpen } = useCommandPalette();

  return (
    <div className="flex h-dvh flex-col bg-[var(--color-canvas)]">
      <TopBar onCommandPaletteOpen={() => setOpen(true)} />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrolling region must be focusable so a keyboard user can scroll a long page that has nothing else to focus (WCAG 2.1.1, axe scrollable-region-focusable)
          tabIndex={0}
          className="flex-1 overflow-y-auto pb-16 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus)] md:pb-0"
        >
          <ErrorBoundary>
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>
      <BottomBar />
      <CommandPalette open={open} onOpenChange={setOpen} />
    </div>
  );
}
