// Platform (owners): the start page of the Platform menu entry, one link per Platform page. Later Platform pages (health,
// payment providers, notices) add their link here.

import { t } from '@ops/lib/t';
import { ChevronRight, Gauge, Mail, Settings, Wrench } from 'lucide-react';
import { Link } from 'react-router';
import { Icon } from '@/components/ui/icon';
import { PlatformFrame } from './parts';

export function PlatformIndexPage() {
  const pages = [
    {
      to: '/platform/settings',
      icon: Settings,
      name: 'Settings',
      title: t('ops.platform.nav.settings', 'Settings'),
      text: t(
        'ops.platform.index.settings',
        'Sign-up daily limit, platform app keys and the switches of a business.',
      ),
    },
    {
      to: '/platform/maintenance',
      icon: Wrench,
      name: 'Wrench',
      title: t('ops.platform.nav.maintenance', 'Maintenance'),
      text: t('ops.platform.index.maintenance', 'The operations tools, each with a preview before it runs.'),
    },
    {
      to: '/platform/email',
      icon: Mail,
      name: 'Mail',
      title: t('ops.platform.nav.email', 'E-mail'),
      text: t(
        'ops.platform.index.email',
        'Mail sender, system e-mails, delivery counts and the lookup of one address.',
      ),
    },
    // M17-08: the plan catalogue and its limits
    {
      to: '/platform/plans',
      icon: Gauge,
      name: 'Gauge',
      title: t('ops.plans.open', 'Plans and limits'),
      text: t(
        'ops.platform.index.plans',
        'Each plan’s limits and how far a business may be moved from them.',
      ),
    },
  ];
  return (
    <PlatformFrame title={t('ops.menu.platform', 'Platform')}>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {pages.map((p) => (
          <li key={p.to}>
            <Link
              to={p.to}
              className="group flex h-full items-start gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4 outline-none transition-colors hover:border-[var(--color-ink)] focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]"
            >
              <Icon
                icon={p.icon}
                name={p.name}
                className="mt-0.5 size-5 shrink-0 text-[var(--color-muted)]"
              />
              <span className="flex flex-1 flex-col gap-1">
                <span className="font-semibold text-[var(--color-ink)]">{p.title}</span>
                <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{p.text}</span>
              </span>
              <Icon
                icon={ChevronRight}
                name="ChevronRight"
                className="mt-0.5 size-4 shrink-0 text-[var(--color-muted)]"
              />
            </Link>
          </li>
        ))}
      </ul>
    </PlatformFrame>
  );
}
