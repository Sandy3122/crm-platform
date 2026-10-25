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
  Shield,
  Users,
  BarChart3,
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

interface NavSection {
  label: string;
  items: NavItem[];
}

const NAV_SECTIONS: NavSection[] = [
  {
    label: 'Main',
    items: [
      { to: '/today', label: 'Today', icon: LayoutDashboard, iconName: 'LayoutDashboard', bottomBar: true },
      { to: '/inbox', label: 'Inbox', icon: Inbox, iconName: 'Inbox', count: 3, bottomBar: true },
      { to: '/calendar', label: 'Calendar', icon: CalendarDays, iconName: 'CalendarDays', bottomBar: true },
      { to: '/patients', label: 'Patients', icon: Users, iconName: 'Users', bottomBar: true },
      { to: '/enquiries', label: 'Enquiries', icon: MessageSquare, iconName: 'MessageSquare', bottomBar: true },
      { to: '/reports', label: 'Reports', icon: BarChart3, iconName: 'BarChart3' },
    ],
  },
  {
    label: 'Admin',
    items: [
      { to: '/settings', label: 'Settings', icon: Settings, iconName: 'Settings' },
      { to: '/roles', label: 'Roles & Permissions', icon: Shield, iconName: 'Shield' },
    ],
  },
];

const ALL_BOTTOM_BAR_ITEMS = NAV_SECTIONS.flatMap((s) => s.items).filter((i) => i.bottomBar);

export function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <aside
      className={cn(
        'hidden md:flex flex-col border-e border-[var(--color-line)] bg-[var(--color-surface)] transition-[width] duration-[var(--duration-normal)]',
        collapsed ? 'w-16' : 'w-56',
      )}
    >
      <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-2 pt-2" aria-label="Main">
        {NAV_SECTIONS.map((section, idx) => (
          <div key={section.label} className={idx > 0 ? 'mt-4' : ''}>
            {!collapsed && (
              <span className="mb-1 block px-2.5 text-[length:var(--text-xs)] font-medium uppercase tracking-wider text-[var(--color-muted)]">
                {section.label}
              </span>
            )}
            {collapsed && idx > 0 && (
              <div className="mx-2 mb-1 border-t border-[var(--color-line)]" />
            )}
            {section.items.map((item) => (
              <SidebarLink key={item.to} item={item} collapsed={collapsed} />
            ))}
          </div>
        ))}
      </nav>

      <div className="flex flex-col gap-0.5 border-t border-[var(--color-line)] px-2 py-2">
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
  return (
    <nav
      className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-around border-t border-[var(--color-line)] bg-[var(--color-surface)] px-2 pb-[env(safe-area-inset-bottom)] md:hidden"
      aria-label="Main"
    >
      {ALL_BOTTOM_BAR_ITEMS.map((item) => (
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
            <span className="absolute end-1 top-1 flex size-4 items-center justify-center rounded-[var(--radius-full)] bg-[var(--color-accent)] text-[length:var(--text-xs)] font-medium text-[var(--color-on-accent)] tabular-nums">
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
          'group relative flex h-9 items-center gap-3 rounded-[var(--radius-control)] px-2.5 text-[length:var(--text-sm)] font-medium transition-colors duration-[var(--duration-fast)]',
          isActive
            ? 'bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]'
            : 'text-[var(--color-muted)] hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-[var(--color-ink)]',
          collapsed && 'justify-center px-0',
        )
      }
    >
      <Icon icon={item.icon} name={item.iconName} className="size-4 shrink-0" />
      {collapsed ? (
        <span className="sr-only">{item.label}</span>
      ) : (
        <span className="truncate">{item.label}</span>
      )}
      {!collapsed && item.count ? (
        <span className="ms-auto flex h-5 min-w-5 items-center justify-center rounded-[var(--radius-full)] bg-[var(--color-accent)] px-1.5 text-[length:var(--text-xs)] font-medium text-[var(--color-on-accent)] tabular-nums">
          {item.count}
        </span>
      ) : null}
      {collapsed && item.count ? (
        <>
          <span className="absolute end-1 top-0.5 flex size-2 rounded-[var(--radius-full)] bg-[var(--color-accent)]" />
          <span className="sr-only">{item.count} unread</span>
        </>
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
      {collapsed ? (
        <span className="sr-only">{label}</span>
      ) : (
        <span className="truncate">{label}</span>
      )}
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
