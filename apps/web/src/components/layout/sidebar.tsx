import { useState } from 'react';
import { NavLink } from 'react-router';
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Inbox,
  LayoutDashboard,
  Lock,
  MessageSquare,
  Settings,
  Stethoscope,
  Users,
} from 'lucide-react';
import { Icon } from '@/components/ui/icon';
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

interface NavItem {
  to: string;
  label: string;
  icon: typeof LayoutDashboard;
  iconName: string;
  count?: number;
  bottomBar?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { to: '/today', label: 'Today', icon: LayoutDashboard, iconName: 'LayoutDashboard', bottomBar: true },
  { to: '/inbox', label: 'Inbox', icon: Inbox, iconName: 'Inbox', count: 3, bottomBar: true },
  { to: '/calendar', label: 'Calendar', icon: CalendarDays, iconName: 'CalendarDays', bottomBar: true },
  { to: '/patients', label: 'Patients', icon: Users, iconName: 'Users', bottomBar: true },
  { to: '/enquiries', label: 'Enquiries', icon: MessageSquare, iconName: 'MessageSquare', bottomBar: true },
  { to: '/reports', label: 'Reports', icon: Stethoscope, iconName: 'Stethoscope' },
];

const BOTTOM_ITEMS: NavItem[] = [
  { to: '/settings', label: 'Settings', icon: Settings, iconName: 'Settings' },
];

export function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <aside
      className={cn(
        'hidden md:flex flex-col border-e border-[var(--color-line)] bg-[var(--color-surface)] transition-[width] duration-[var(--duration-normal)]',
        collapsed ? 'w-16' : 'w-56',
      )}
    >
      <nav className="flex flex-1 flex-col gap-1 px-2 pt-2" aria-label="Main">
        {NAV_ITEMS.map((item) => (
          <SidebarLink key={item.to} item={item} collapsed={collapsed} />
        ))}
      </nav>

      <div className="flex flex-col gap-1 border-t border-[var(--color-line)] px-2 py-2">
        {BOTTOM_ITEMS.map((item) => (
          <SidebarLink key={item.to} item={item} collapsed={collapsed} />
        ))}
        <SidebarButton
          icon={Lock}
          iconName="Lock"
          label="Lock"
          collapsed={collapsed}
          onClick={() => {
            /* lock-and-switch: clear caches, drafts, in-memory data */
          }}
        />
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="flex h-9 items-center justify-center rounded-[var(--radius-control)] text-[var(--color-muted)] transition-colors duration-[var(--duration-fast)] hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-[var(--color-ink)]"
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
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

export function BottomBar() {
  const items = NAV_ITEMS.filter((i) => i.bottomBar);
  return (
    <nav
      className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-around border-t border-[var(--color-line)] bg-[var(--color-surface)] px-2 pb-[env(safe-area-inset-bottom)] md:hidden"
      aria-label="Main"
    >
      {items.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          className={({ isActive }) =>
            cn(
              'relative flex flex-col items-center gap-0.5 px-3 py-2 text-[length:var(--text-xs)] transition-colors duration-[var(--duration-fast)]',
              isActive ? 'text-[var(--color-accent)]' : 'text-[var(--color-muted)]',
            )
          }
        >
          <Icon icon={item.icon} name={item.iconName} className="size-5" />
          <span>{item.label}</span>
          {item.count ? (
            <span className="absolute end-1 top-1 flex size-4 items-center justify-center rounded-[var(--radius-full)] bg-[var(--color-danger)] text-[10px] font-medium text-white tabular-nums">
              {item.count}
            </span>
          ) : null}
        </NavLink>
      ))}
    </nav>
  );
}

function SidebarLink({ item, collapsed }: { item: NavItem; collapsed: boolean }) {
  const link = (
    <NavLink
      to={item.to}
      className={({ isActive }) =>
        cn(
          'group flex h-9 items-center gap-3 rounded-[var(--radius-control)] px-2.5 text-[length:var(--text-sm)] font-medium transition-colors duration-[var(--duration-fast)]',
          isActive
            ? 'bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]'
            : 'text-[var(--color-muted)] hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-[var(--color-ink)]',
          collapsed && 'justify-center px-0',
        )
      }
    >
      <Icon icon={item.icon} name={item.iconName} className="size-4 shrink-0" />
      {!collapsed && <span className="truncate">{item.label}</span>}
      {!collapsed && item.count ? (
        <span className="ms-auto flex h-5 min-w-5 items-center justify-center rounded-[var(--radius-full)] bg-[var(--color-danger)] px-1.5 text-[10px] font-medium text-white tabular-nums">
          {item.count}
        </span>
      ) : null}
      {collapsed && item.count ? (
        <span className="absolute end-1 top-0.5 flex size-2 rounded-[var(--radius-full)] bg-[var(--color-danger)]" />
      ) : null}
    </NavLink>
  );

  if (collapsed) {
    return (
      <TooltipTrigger delay={300}>
        {link}
        <Tooltip placement="end">{item.label}</Tooltip>
      </TooltipTrigger>
    );
  }
  return link;
}

function SidebarButton({
  icon,
  iconName,
  label,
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
      className={cn(
        'group flex h-9 items-center gap-3 rounded-[var(--radius-control)] px-2.5 text-[length:var(--text-sm)] font-medium text-[var(--color-muted)] transition-colors duration-[var(--duration-fast)] hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-[var(--color-ink)]',
        collapsed && 'justify-center px-0',
      )}
    >
      <Icon icon={icon} name={iconName} className="size-4 shrink-0" />
      {!collapsed && <span className="truncate">{label}</span>}
    </button>
  );

  if (collapsed) {
    return (
      <TooltipTrigger delay={300}>
        {btn}
        <Tooltip placement="end">{label}</Tooltip>
      </TooltipTrigger>
    );
  }
  return btn;
}
