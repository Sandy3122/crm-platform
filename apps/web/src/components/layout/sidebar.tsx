import { ChevronLeft, ChevronRight, Lock, MoreHorizontal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, Focusable, RouterProvider } from 'react-aria-components';
import { NavLink, useHref, useLocation, useNavigate } from 'react-router';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Icon } from '@/components/ui/icon';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { NAME_ONLY, Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { NAV, type NavItem } from '@/nav/config';
import { label, msg } from '@/nav/labels';

// The sidebar, the bottom bar and the "More" sheet all read the one navigation config (src/nav/config.ts).
// `permission` is carried by the config but does not hide anything yet: the browser has no permissions source,
// the API stays the one enforcement point, and a screen the person may not open shows the "not permitted" state.

const SECTIONS = [
  { id: 'main' as const, label: { id: 'nav.section.main', message: 'Main' } },
  { id: 'admin' as const, label: { id: 'nav.section.admin', message: 'Admin' } },
];

const BOTTOM_BAR_ITEMS = NAV.filter((i) => i.bottomBar);
const MORE_ITEMS = NAV.filter((i) => !i.bottomBar);

const ITEM_BASE =
  'group relative flex h-9 items-center gap-3 rounded-[var(--radius-control)] px-2.5 text-[length:var(--text-sm)] font-medium transition-colors duration-[var(--duration-fast)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]';
const ITEM_ACTIVE = 'bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]';
const ITEM_IDLE =
  'text-[var(--color-muted)] hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-[var(--color-ink)]';

const toPath = (item: NavItem) => `/${item.path}`;

/** Start padding by depth under a module (logical, so it flips in right-to-left). */
const INDENT = ['ps-2.5', 'ps-6', 'ps-9'] as const;
const indent = (depth: number) => INDENT[Math.min(depth, INDENT.length - 1)];

/**
 * After a route change the current link is brought into view inside the menu (the long menu scrolls). Only the menu's
 * own scroll moves, never the page, and not with motion for a person who asked for none.
 */
function scrollCurrentIntoView(box: HTMLElement | null) {
  const current = box?.querySelectorAll('a[aria-current="page"], button[data-current="true"]');
  const link = current?.item(current.length - 1);
  if (!box || !link) return;
  const b = box.getBoundingClientRect();
  const l = link.getBoundingClientRect();
  const by = l.top < b.top ? l.top - b.top : l.bottom > b.bottom ? l.bottom - b.bottom : 0;
  if (by === 0) return;
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  box.scrollBy({ top: by, behavior: calm ? 'auto' : 'smooth' });
}

export function Sidebar() {
  // On a tablet (768 to 1023) the menu starts as icons, so a page with its own side panel (Settings) keeps room to read;
  // the button still opens it.
  const [collapsed, setCollapsed] = useState(() => window.matchMedia('(max-width: 1023px)').matches);
  const navRef = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the address or the width of the menu changes
  useEffect(() => scrollCurrentIntoView(navRef.current), [pathname, collapsed]);

  return (
    <aside
      className={cn(
        'hidden md:flex flex-col border-e border-[var(--color-line)] bg-[var(--color-surface)] transition-[width] duration-[var(--duration-normal)]',
        collapsed ? 'w-16' : 'w-56',
      )}
    >
      <nav
        ref={navRef}
        className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-2 pt-2"
        aria-label={msg({ id: 'nav.main', message: 'Main' })}
      >
        {SECTIONS.map((section, idx) => {
          const items = NAV.filter((i) => (i.section ?? 'main') === section.id);
          if (items.length === 0) return null;
          return (
            <div key={section.id} className={idx > 0 ? 'mt-4' : ''}>
              {!collapsed && (
                <span className="mb-1 block px-2.5 text-[length:var(--text-xs)] font-medium text-[var(--color-muted)]">
                  {msg(section.label)}
                </span>
              )}
              {collapsed && idx > 0 && <div className="mx-2 mb-1 border-t border-[var(--color-line)]" />}
              {items.map((item) => (
                <SidebarItem key={item.id} item={item} collapsed={collapsed} />
              ))}
            </div>
          );
        })}
      </nav>

      <div className="flex flex-col gap-0.5 border-t border-[var(--color-line)] px-2 py-2">
        <SidebarButton
          icon={Lock}
          iconName="Lock"
          label={msg({ id: 'nav.lock', message: 'Lock' })}
          collapsed={collapsed}
          onClick={() => {
            /* lock-and-switch: clear caches, drafts, in-memory data (waits for the PIN decision) */
          }}
        />
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className={cn(
            'flex h-9 items-center justify-center rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
            'text-[var(--color-muted)] transition-colors duration-[var(--duration-fast)] hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-[var(--color-ink)]',
          )}
          aria-expanded={!collapsed}
          aria-label={
            collapsed
              ? msg({ id: 'nav.expand', message: 'Expand sidebar' })
              : msg({ id: 'nav.collapse', message: 'Collapse sidebar' })
          }
        >
          <Icon
            icon={collapsed ? ChevronRight : ChevronLeft}
            name={collapsed ? 'ChevronRight' : 'ChevronLeft'}
            className="size-4"
          />
        </button>
      </div>
    </aside>
  );
}

/**
 * One module. A module with children (a group of pages) opens its list under it while one of its pages is open,
 * except a `subNav: 'sidebar'` module (Settings): its pages are a secondary panel beside the screen (SettingsNav in
 * nav/frame.tsx), so the main sidebar stays short.
 */
function SidebarItem({ item, collapsed }: { item: NavItem; collapsed: boolean }) {
  const { pathname } = useLocation();
  const open =
    !collapsed &&
    item.subNav !== 'sidebar' &&
    (item.children?.length ?? 0) > 0 &&
    pathname.startsWith(`${toPath(item)}/`);
  if (collapsed && item.subNav !== 'sidebar' && (item.children?.length ?? 0) > 0) {
    return <CollapsedGroup item={item} />;
  }
  return (
    <>
      <SidebarLink item={item} collapsed={collapsed} />
      {open ? <SubNav items={item.children ?? []} base={toPath(item)} depth={1} /> : null}
    </>
  );
}

/**
 * A module with pages, in the collapsed menu: its icon opens a small menu beside it with the module's name and its
 * pages, the open page marked (a tick and a heavier word, not colour alone). Arrow keys, Enter and Escape are React
 * Aria's; Escape returns focus to the icon. The name also shows on hover and focus, as on a plain icon.
 */
function CollapsedGroup({ item }: { item: NavItem }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const text = label(item.label);
  const pages = (item.children ?? []).filter((c) => !c.children?.length);
  const active = pathname === toPath(item) || pathname.startsWith(`${toPath(item)}/`);
  return (
    <DropdownMenu>
      <TooltipTrigger delay={300}>
        <Button
          {...NAME_ONLY}
          data-current={active ? 'true' : undefined}
          className={cn(ITEM_BASE, 'w-full justify-center px-0', active ? ITEM_ACTIVE : ITEM_IDLE)}
        >
          <Icon icon={item.icon} name={item.iconName} className="size-4 shrink-0" />
          <span className="sr-only">{text}</span>
        </Button>
        <Tooltip placement="end">{text}</Tooltip>
      </TooltipTrigger>
      {/* the pages are real links (a new tab, a copied address); React Aria hands the click to the router, here only */}
      <RouterProvider navigate={(to) => void navigate(to)} useHref={useHref}>
        <DropdownMenuContent placement="end top" popoverClassName="min-w-48" header={text} aria-label={text}>
          {pages.map((page) => {
            const to = `${toPath(item)}/${page.path}`;
            return (
              <DropdownMenuItem
                key={page.id}
                id={page.id}
                href={to}
                current={pathname === to}
                textValue={label(page.label)}
                className={cn(
                  'data-[focused]:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] data-[focused]:text-[var(--color-ink)] data-[hovered]:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] data-[hovered]:text-[var(--color-ink)]',
                  pathname === to && 'font-semibold',
                )}
              >
                {label(page.label)}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </RouterProvider>
    </DropdownMenu>
  );
}

/** The pages (and groups of pages) under a module; the group with the open page is always expanded. */
export function SubNav({
  items,
  base,
  depth,
  rowClass = 'h-8',
  onNavigate,
}: {
  items: NavItem[];
  base: string;
  depth: number;
  rowClass?: string;
  onNavigate?: () => void;
}) {
  return (
    <ul className="mb-1 flex flex-col gap-0.5">
      {items.map((child) => {
        const to = `${base}/${child.path}`;
        if (child.children?.length) {
          return (
            <li key={child.id}>
              <span
                className={cn(
                  'block pe-2.5 pb-0.5 pt-2 text-[length:var(--text-xs)] font-medium text-[var(--color-muted)]',
                  indent(depth),
                )}
              >
                {label(child.label)}
              </span>
              <SubNav
                items={child.children}
                base={to}
                depth={depth + 1}
                rowClass={rowClass}
                onNavigate={onNavigate}
              />
            </li>
          );
        }
        return (
          <li key={child.id}>
            <NavLink
              to={to}
              onClick={onNavigate}
              className={({ isActive }) =>
                cn(ITEM_BASE, rowClass, indent(depth), isActive ? ITEM_ACTIVE : ITEM_IDLE)
              }
            >
              <span className="truncate">{label(child.label)}</span>
            </NavLink>
          </li>
        );
      })}
    </ul>
  );
}

export function BottomBar() {
  return (
    <nav
      className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-around border-t border-[var(--color-line)] bg-[var(--color-surface)] px-2 pb-[env(safe-area-inset-bottom)] md:hidden"
      aria-label={msg({ id: 'nav.main', message: 'Main' })}
    >
      {BOTTOM_BAR_ITEMS.map((item) => (
        <NavLink
          key={item.id}
          to={toPath(item)}
          className={({ isActive }) =>
            cn(
              'relative flex flex-col items-center gap-0.5 px-3 py-2 text-[length:var(--text-xs)] outline-none transition-colors duration-[var(--duration-fast)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
              isActive ? 'text-[var(--color-accent)]' : 'text-[var(--color-muted)]',
            )
          }
        >
          <Icon icon={item.icon} name={item.iconName} className="size-5" />
          <span>{label(item.label)}</span>
        </NavLink>
      ))}
      <MoreSheet />
    </nav>
  );
}

/**
 * Every module that has no room in the bottom bar, with the pages inside a module that has groups, so no screen is
 * out of reach on a phone (the sidebar, where those pages are listed, is hidden below the md breakpoint).
 */
function MoreSheet() {
  const title = msg({ id: 'nav.more', message: 'More' });
  const { pathname } = useLocation();
  const inMore = MORE_ITEMS.some(
    (item) => pathname === toPath(item) || pathname.startsWith(`${toPath(item)}/`),
  );
  return (
    <Sheet>
      <SheetTrigger>
        <Button
          className={cn(
            'relative flex flex-col items-center gap-0.5 px-3 py-2 text-[length:var(--text-xs)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
            inMore ? 'text-[var(--color-accent)]' : 'text-[var(--color-muted)]',
          )}
        >
          <Icon icon={MoreHorizontal} name="MoreHorizontal" className="size-5" />
          <span>{title}</span>
        </Button>
      </SheetTrigger>
      <SheetContent side="bottom" className="max-h-[70dvh]">
        {({ close }) => (
          <>
            <SheetHeader>
              <SheetTitle>{title}</SheetTitle>
            </SheetHeader>
            <ul className="flex flex-col gap-0.5 p-3 pb-6">
              {MORE_ITEMS.map((item) => (
                <li key={item.id}>
                  {item.children?.length ? (
                    <>
                      <span className="flex h-11 items-center gap-3 px-2.5 text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]">
                        <Icon icon={item.icon} name={item.iconName} className="size-4 shrink-0" />
                        <span className="truncate">{label(item.label)}</span>
                      </span>
                      <SubNav
                        items={item.children}
                        base={toPath(item)}
                        depth={1}
                        rowClass="h-11"
                        onNavigate={close}
                      />
                    </>
                  ) : (
                    <NavLink
                      to={toPath(item)}
                      onClick={close}
                      className={({ isActive }) => cn(ITEM_BASE, 'h-11', isActive ? ITEM_ACTIVE : ITEM_IDLE)}
                    >
                      <Icon icon={item.icon} name={item.iconName} className="size-4 shrink-0" />
                      <span className="truncate">{label(item.label)}</span>
                    </NavLink>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function SidebarLink({ item, collapsed }: { item: NavItem; collapsed: boolean }) {
  const text = label(item.label);
  const link = (
    <NavLink
      to={toPath(item)}
      {...(collapsed ? NAME_ONLY : {})}
      className={({ isActive }) =>
        cn(ITEM_BASE, isActive ? ITEM_ACTIVE : ITEM_IDLE, collapsed && 'justify-center px-0')
      }
    >
      <Icon icon={item.icon} name={item.iconName} className="size-4 shrink-0" />
      {collapsed ? <span className="sr-only">{text}</span> : <span className="truncate">{text}</span>}
    </NavLink>
  );

  if (collapsed) {
    return (
      <TooltipTrigger delay={300}>
        {/* a router link is not a React Aria component: Focusable hands it the hover and focus handlers the tooltip needs */}
        <Focusable>{link}</Focusable>
        <Tooltip placement="end">{text}</Tooltip>
      </TooltipTrigger>
    );
  }
  return link;
}

function SidebarButton({
  icon,
  iconName,
  label: text,
  collapsed,
  onClick,
}: {
  icon: typeof Lock;
  iconName: string;
  label: string;
  collapsed: boolean;
  onClick: () => void;
}) {
  const btn = (
    <button
      type="button"
      onClick={onClick}
      {...(collapsed ? NAME_ONLY : {})}
      className={cn(ITEM_BASE, ITEM_IDLE, collapsed && 'justify-center px-0')}
    >
      <Icon icon={icon} name={iconName} className="size-4 shrink-0" />
      {collapsed ? <span className="sr-only">{text}</span> : <span className="truncate">{text}</span>}
    </button>
  );

  if (collapsed) {
    return (
      <TooltipTrigger delay={300}>
        <Focusable>{btn}</Focusable>
        <Tooltip placement="end">{text}</Tooltip>
      </TooltipTrigger>
    );
  }
  return btn;
}
