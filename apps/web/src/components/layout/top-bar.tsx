import { Check, ChevronDown, LogOut, Monitor, Moon, Search, Sun, User } from 'lucide-react';
import { lazy, Suspense, useSyncExternalStore } from 'react';
import {
  Button,
  Dialog,
  DialogTrigger,
  Menu,
  MenuItem,
  MenuSection,
  MenuTrigger,
  Popover,
  Separator,
} from 'react-aria-components';
import { useNavigate } from 'react-router';
import { logout } from '@/api/auth';
import { ApiError, isForbidden } from '@/api/errors';
import { Icon } from '@/components/ui/icon';
import { Kbd } from '@/components/ui/kbd';
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { getStoredTheme, setTheme, subscribeTheme, type Theme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { chooseLocation, useChosenLocation } from '@/records/location-choice';
import { useLocationsQuery } from '@/records/lookups';
import { t } from '@/records/t';

// Loaded on its own after the first screen (the first-load budget has no room for it)
const ContactSearchBox = lazy(() => import('./contact-search-box'));

interface TopBarProps {
  onCommandPaletteOpen: () => void;
}

export function TopBar({ onCommandPaletteOpen }: TopBarProps) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4">
      {/* Tenant name — left side */}
      <span className="hidden text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)] sm:inline">
        {t('topbar.appName', 'CRM Platform')}
      </span>

      {/* Search for a Contact by name or phone */}
      <Suspense>
        <ContactSearchBox />
      </Suspense>

      {/* Command palette trigger: the icon alone on a phone, with the shortcut and the words as the screen widens */}
      <button
        type="button"
        onClick={onCommandPaletteOpen}
        aria-label={t('palette.search', 'Search or go to…')}
        aria-keyshortcuts="Meta+K Control+K"
        className="ms-auto flex h-8 items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-control-border)] bg-[var(--color-canvas)] px-2 text-[length:var(--text-sm)] text-[var(--color-muted)] transition-colors sm:px-3 duration-[var(--duration-fast)] hover:border-[var(--color-ink)]"
      >
        <Icon icon={Search} name="Search" className="size-3.5 shrink-0" />
        <span className="hidden text-start lg:inline" aria-hidden="true">
          {t('palette.search', 'Search or go to…')}
        </span>
        <Kbd className="hidden sm:inline">
          <bdi>⌘K</bdi>
        </Kbd>
      </button>

      <div className="flex items-center gap-1">
        {/* The workspace's Locations (information only until the calendar adds a choice) */}
        <LocationsInfo />

        {/* User menu */}
        <UserMenu />
      </div>
    </header>
  );
}

/**
 * The Locations of this workspace, read from GET /v1/locations (M2-01). It lists the real names of the signed-in
 * tenant and never a fixed set. With more than one Location, it is the ONE chooser (`records/location-choice`): the
 * Location picked here is what Calendar opens to, and picking it there updates this button too. With exactly one
 * Location there is nothing to choose, so the popover only names it. While the call loads, is refused (403) or
 * fails, the button says "Locations" and the list says which of the three it is.
 */
function LocationsInfo() {
  const locations = useLocationsQuery();
  const rows = locations.data ?? [];
  const chosenId = useChosenLocation();
  const single = rows.length === 1 ? rows[0] : undefined;
  const current = rows.length > 1 ? (rows.find((l) => l.id === chosenId) ?? undefined) : single;
  const label = current?.name ?? t('topbar.locations.button', 'Locations');
  const refused = locations.error instanceof ApiError && isForbidden(locations.error);
  const status = 'px-2 py-1.5 text-[length:var(--text-sm)] text-[var(--color-muted)]';
  return (
    <DialogTrigger>
      <TooltipTrigger isDisabled={!single}>
        <Button
          aria-label={
            single ? t('topbar.locations.buttonOne', 'Location: {name}', { name: single.name }) : undefined
          }
          className="flex h-8 items-center gap-1.5 rounded-[var(--radius-control)] px-2.5 text-[length:var(--text-sm)] text-[var(--color-ink)] transition-colors duration-[var(--duration-fast)] hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-focus)]"
        >
          <span className="max-w-32 truncate max-sm:max-w-12">{label}</span>
          <Icon icon={ChevronDown} name="ChevronDown" className="size-3.5 text-[var(--color-muted)]" />
        </Button>
        <Tooltip>{label}</Tooltip>
      </TooltipTrigger>
      <Popover
        placement="bottom end"
        className="w-56 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-1 shadow-[var(--shadow-float)] transition-opacity duration-[var(--duration-fast)] data-[entering]:opacity-0 data-[exiting]:opacity-0"
      >
        <Dialog aria-label={t('topbar.locations.title', 'Your locations')} className="outline-none">
          {({ close }) =>
            locations.isPending ? (
              <p role="status" className={status}>
                {t('topbar.locations.loading', 'Loading locations…')}
              </p>
            ) : refused ? (
              <p role="status" className={status}>
                {t('topbar.locations.refused', 'You do not have access to the list of locations.')}
              </p>
            ) : locations.isError ? (
              <p role="status" className={status}>
                {t('topbar.locations.error', 'Locations could not be loaded. Try again later.')}
              </p>
            ) : rows.length === 0 ? (
              <p role="status" className={status}>
                {t('topbar.locations.empty', 'No locations yet.')}
              </p>
            ) : rows.length === 1 ? (
              <p className="break-words px-2 py-1.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {rows[0]?.name}
              </p>
            ) : (
              <>
                <p className="px-2 py-1.5 text-[length:var(--text-xs)] text-[var(--color-muted)]">
                  {t('topbar.locations.note', 'Calendar opens to the Location you choose here.')}
                </p>
                <ul className="m-0 list-none p-0">
                  {rows.map((l) => {
                    const selected = l.id === current?.id;
                    return (
                      <li key={l.id}>
                        <button
                          type="button"
                          aria-current={selected || undefined}
                          onClick={() => {
                            chooseLocation(l.id);
                            close();
                          }}
                          className="flex w-full items-center gap-2 break-words rounded-[var(--radius-control)] px-2 py-1.5 text-start text-[length:var(--text-sm)] text-[var(--color-ink)] outline-none transition-colors duration-[var(--duration-fast)] hover:bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-focus)]"
                        >
                          <span className="min-w-0 flex-1">{l.name}</span>
                          {selected ? (
                            <Icon
                              icon={Check}
                              name="Check"
                              className="size-3.5 shrink-0 text-[var(--color-accent)]"
                            />
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )
          }
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

const THEMES: { id: Theme; icon: typeof Sun; iconName: string; label: () => string }[] = [
  { id: 'light', icon: Sun, iconName: 'Sun', label: () => t('topbar.theme.light', 'Light theme') },
  { id: 'dark', icon: Moon, iconName: 'Moon', label: () => t('topbar.theme.dark', 'Dark theme') },
  { id: 'system', icon: Monitor, iconName: 'Monitor', label: () => t('topbar.theme.system', 'System theme') },
];

function UserMenu() {
  const navigate = useNavigate();
  // the palette can change the theme while this menu stays mounted: read it from the one store
  const theme = useSyncExternalStore(subscribeTheme, getStoredTheme, getStoredTheme);
  // logout clears every client cache even when the server cannot be reached; then the sign-in screen
  const signOut = () => {
    void logout()
      .catch(() => undefined)
      .finally(() => navigate('/sign-in', { replace: true }));
  };
  return (
    <MenuTrigger>
      <Button
        aria-label={t('topbar.userMenu', 'User menu')}
        className="flex size-8 items-center justify-center rounded-[var(--radius-full)] bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] text-[var(--color-accent)] transition-colors duration-[var(--duration-fast)] hover:bg-[color-mix(in_srgb,var(--color-accent)_18%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-focus)]"
      >
        <Icon icon={User} name="User" className="size-4" />
      </Button>
      <Popover
        placement="bottom end"
        className="w-52 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-1 shadow-[var(--shadow-float)] transition-opacity duration-[var(--duration-fast)] data-[entering]:opacity-0 data-[exiting]:opacity-0"
      >
        <Menu className="outline-none">
          <MenuSection
            aria-label={t('topbar.theme.group', 'Theme')}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[theme]}
            onSelectionChange={(keys) => {
              const next = [...keys][0];
              if (next === 'light' || next === 'dark' || next === 'system') setTheme(next);
            }}
          >
            {THEMES.map(({ id, icon, iconName, label }) => (
              <MenuItem key={id} id={id} textValue={label()} className={menuItemClass}>
                {({ isSelected }) => (
                  <>
                    <Icon icon={icon} name={iconName} className="size-4" />
                    <span className="flex-1">{label()}</span>
                    {isSelected ? <Icon icon={Check} name="Check" className="size-4" /> : null}
                  </>
                )}
              </MenuItem>
            ))}
          </MenuSection>
          <Separator className="my-1 h-px bg-[var(--color-line)]" />
          <MenuItem
            onAction={signOut}
            className={cn(
              menuItemClass,
              'text-[var(--color-danger)] data-[focused]:bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] data-[focused]:text-[var(--color-danger)]',
            )}
          >
            <Icon icon={LogOut} name="LogOut" className="size-4" />
            <span>{t('topbar.signOut', 'Sign out')}</span>
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

const menuItemClass =
  'flex cursor-default items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-sm text-[var(--color-ink)] outline-none data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[var(--color-on-accent)]';
