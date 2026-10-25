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
        <main className="flex-1 overflow-y-auto pb-16 md:pb-0">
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
