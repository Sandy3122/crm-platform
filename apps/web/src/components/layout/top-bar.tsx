import { ChevronDown, LogOut, Monitor, Moon, Search, Sun, User } from 'lucide-react';
import { Button, Menu, MenuItem, MenuTrigger, Popover, Separator } from 'react-aria-components';
import { useNavigate } from 'react-router';
import { logout } from '@/api/auth';
import { Icon } from '@/components/ui/icon';
import { Kbd } from '@/components/ui/kbd';
import { cn } from '@/lib/utils';

interface TopBarProps {
  onCommandPaletteOpen: () => void;
}

export function TopBar({ onCommandPaletteOpen }: TopBarProps) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4">
      {/* Tenant name — left side */}
      <span className="text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]">CRM Platform</span>

      {/* Command palette trigger */}
      <button
        type="button"
        onClick={onCommandPaletteOpen}
        aria-label="Search or go to…"
        className="ms-2 flex h-8 flex-1 max-w-sm items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-control-border)] bg-[var(--color-canvas)] px-3 text-[length:var(--text-sm)] text-[var(--color-muted)] transition-colors duration-[var(--duration-fast)] hover:border-[var(--color-ink)]"
      >
        <Icon icon={Search} name="Search" className="size-3.5 shrink-0" />
        <span className="hidden flex-1 text-start sm:inline" aria-hidden="true">
          Search or go to…
        </span>
        <Kbd className="ms-auto hidden sm:inline">
          <bdi>⌘K</bdi>
        </Kbd>
      </button>

      <div className="ms-auto flex items-center gap-1">
        {/* Location switcher */}
        <LocationSwitcher />

        {/* User menu */}
        <UserMenu />
      </div>
    </header>
  );
}

function LocationSwitcher() {
  return (
    <MenuTrigger>
      <Button className="flex h-8 items-center gap-1.5 rounded-[var(--radius-control)] px-2.5 text-[length:var(--text-sm)] text-[var(--color-ink)] transition-colors duration-[var(--duration-fast)] hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-focus)]">
        <span className="max-w-[120px] truncate">Marina</span>
        <Icon icon={ChevronDown} name="ChevronDown" className="size-3.5 text-[var(--color-muted)]" />
      </Button>
      <Popover
        placement="bottom end"
        className="w-48 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-1 shadow-[var(--shadow-float)] transition-opacity duration-[var(--duration-fast)] data-[entering]:opacity-0 data-[exiting]:opacity-0"
      >
        <Menu className="outline-none">
          <MenuItem className="flex cursor-default items-center rounded-[var(--radius-control)] px-2 py-1.5 text-sm text-[var(--color-ink)] outline-none data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[var(--color-on-accent)]">
            Marina
          </MenuItem>
          <MenuItem className="flex cursor-default items-center rounded-[var(--radius-control)] px-2 py-1.5 text-sm text-[var(--color-ink)] outline-none data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[var(--color-on-accent)]">
            Downtown
          </MenuItem>
          <MenuItem className="flex cursor-default items-center rounded-[var(--radius-control)] px-2 py-1.5 text-sm text-[var(--color-ink)] outline-none data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[var(--color-on-accent)]">
            JBR
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

function UserMenu() {
  const navigate = useNavigate();
  // logout clears every client cache even when the server cannot be reached; then the sign-in screen
  const signOut = () => {
    void logout()
      .catch(() => undefined)
      .finally(() => navigate('/sign-in', { replace: true }));
  };
  return (
    <MenuTrigger>
      <Button
        aria-label="User menu"
        className="flex size-8 items-center justify-center rounded-[var(--radius-full)] bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] text-[var(--color-accent)] transition-colors duration-[var(--duration-fast)] hover:bg-[color-mix(in_srgb,var(--color-accent)_18%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-focus)]"
      >
        <Icon icon={User} name="User" className="size-4" />
      </Button>
      <Popover
        placement="bottom end"
        className="w-52 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-1 shadow-[var(--shadow-float)] transition-opacity duration-[var(--duration-fast)] data-[entering]:opacity-0 data-[exiting]:opacity-0"
      >
        <Menu className="outline-none">
          <MenuItem className={menuItemClass}>
            <Icon icon={Sun} name="Sun" className="size-4" />
            <span>Light theme</span>
          </MenuItem>
          <MenuItem className={menuItemClass}>
            <Icon icon={Moon} name="Moon" className="size-4" />
            <span>Dark theme</span>
          </MenuItem>
          <MenuItem className={menuItemClass}>
            <Icon icon={Monitor} name="Monitor" className="size-4" />
            <span>System theme</span>
          </MenuItem>
          <Separator className="my-1 h-px bg-[var(--color-line)]" />
          <MenuItem
            onAction={signOut}
            className={cn(
              menuItemClass,
              'text-[var(--color-danger)] data-[focused]:bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] data-[focused]:text-[var(--color-danger)]',
            )}
          >
            <Icon icon={LogOut} name="LogOut" className="size-4" />
            <span>Sign out</span>
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

const menuItemClass =
  'flex cursor-default items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-sm text-[var(--color-ink)] outline-none data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[var(--color-on-accent)]';
