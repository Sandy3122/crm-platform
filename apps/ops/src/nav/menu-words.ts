// Words and icons of the menu entries, and what each page will hold (its empty state until its task builds it).

import { t } from '@ops/lib/t';
import type { MenuKey } from '@ops/nav/menu';
import {
  Building2,
  HeartPulse,
  House,
  type LucideIcon,
  Megaphone,
  ScrollText,
  Server,
  ShieldCheck,
  UsersRound,
  Wallet,
} from 'lucide-react';

export interface MenuWords {
  label: string;
  icon: LucideIcon;
  emptyTitle: string;
  emptyDescription: string;
}

export function menuWords(key: MenuKey): MenuWords {
  switch (key) {
    case 'home':
      return {
        label: t('ops.menu.home', 'Home'),
        icon: House,
        emptyTitle: t('ops.home.empty.title', 'Nothing needs a decision'),
        emptyDescription: t(
          'ops.home.empty.description',
          'Businesses whose bundle has ended or whose payment is missing will be listed here.',
        ),
      };
    case 'businesses':
      return {
        label: t('ops.menu.businesses', 'Businesses'),
        icon: Building2,
        emptyTitle: t('ops.businesses.empty.title', 'No businesses to show yet'),
        emptyDescription: t(
          'ops.businesses.empty.description',
          'Every business on the platform will be listed here with its state, plan and usage.',
        ),
      };
    case 'people':
      return {
        label: t('ops.menu.people', 'People'),
        icon: UsersRound,
        emptyTitle: t('ops.people.empty.title', 'No staff users to show yet'),
        emptyDescription: t(
          'ops.people.empty.description',
          'Find a staff user of any business here to reset their sign-in or clear an IP list.',
        ),
      };
    case 'money':
      return {
        label: t('ops.menu.money', 'Money'),
        icon: Wallet,
        emptyTitle: t('ops.money.empty.title', 'No payments or invoices yet'),
        emptyDescription: t(
          'ops.money.empty.description',
          'Bundles, payments, invoices and payment links for every business will be listed here.',
        ),
      };
    case 'notices':
      return {
        label: t('ops.menu.notices', 'Notices'),
        icon: Megaphone,
        emptyTitle: t('ops.notices.empty.title', 'No notices yet'),
        emptyDescription: t(
          'ops.notices.empty.description',
          'Tell businesses about planned work or a new feature. A notice shows as a banner in their CRM.',
        ),
      };
    case 'team':
      return {
        label: t('ops.menu.team', 'Our team'),
        icon: ShieldCheck,
        emptyTitle: t('ops.team.empty.title', 'No team members to show yet'),
        emptyDescription: t(
          'ops.team.empty.description',
          'Invite people to the console, set their role and turn off their access here.',
        ),
      };
    case 'platform':
      return {
        label: t('ops.menu.platform', 'Platform'),
        icon: Server,
        emptyTitle: t('ops.platform.empty.title', 'No platform settings to show yet'),
        emptyDescription: t(
          'ops.platform.empty.description',
          'System health, settings, payment providers, e-mail and maintenance tools will be here.',
        ),
      };
    case 'health':
      return {
        label: t('ops.menu.health', 'System health'),
        icon: HeartPulse,
        emptyTitle: t('ops.health.empty.title', 'Every business is running smoothly'),
        emptyDescription: t(
          'ops.health.empty.description',
          'A business shows up here when one of its background tasks fails, a partner delivery or a connection breaks, or messages are held.',
        ),
      };
    case 'activity':
      return {
        label: t('ops.menu.activity', 'Activity log'),
        icon: ScrollText,
        emptyTitle: t('ops.activity.empty.title', 'No activity yet'),
        emptyDescription: t(
          'ops.activity.empty.description',
          'Every action our team takes in the console is recorded here. Entries cannot be changed or deleted.',
        ),
      };
  }
}
