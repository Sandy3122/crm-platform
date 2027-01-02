// The Today screen. It shows the first-run checklist and four shortcuts to where the day's work happens. It never
// draws made-up customers, counts or lists (owner, 2026-12-30): a section with no live source says so and links to
// the screen that holds the work. When a section gets a real read, it replaces the empty state in that section only.
import { Bot, Inbox, ListChecks, Users } from 'lucide-react';
import type { ComponentType } from 'react';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { entityLabel } from '@/nav/labels';
import { lower, t } from '@/records/t';
import { FirstRunChecklist } from './first-run';

export function Component() {
  const leads = entityLabel('inquiry', 'many');
  const activities = entityLabel('task', 'many');

  return (
    <div className="flex flex-col gap-6 p-6">
      <div>
        <h1
          id="today-title"
          tabIndex={-1}
          className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
        >
          {t('today.title', 'Today')}
        </h1>
        <p className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('today.subtitle', 'Start here, then go to the screen where the work happens.')}
        </p>
      </div>

      <FirstRunChecklist />

      <div className="grid gap-6 md:grid-cols-2">
        <DashboardSection
          title={t('today.conversations.title', 'Recent conversations')}
          action={{ label: t('today.conversations.action', 'Open the inbox'), to: '/inbox' }}
        >
          <Nothing
            icon={Inbox}
            iconName="Inbox"
            text={t('today.conversations.empty', 'Open the inbox to read and answer customer messages.')}
          />
        </DashboardSection>

        <DashboardSection
          title={t('today.followups.title', 'Follow-ups due')}
          action={{
            label: t('today.followups.action', 'Open {things}', { things: activities }),
            to: '/activities',
          }}
        >
          <Nothing
            icon={ListChecks}
            iconName="ListChecks"
            text={t('today.followups.empty', 'What is due is listed with your {things}.', {
              things: lower(activities),
            })}
          />
        </DashboardSection>

        <DashboardSection
          title={t('today.leads.title', 'New {things}', { things: lower(leads) })}
          action={{ label: t('today.leads.action', 'Open {things}', { things: leads }), to: '/leads' }}
        >
          <Nothing
            icon={Users}
            iconName="Users"
            text={t('today.leads.empty', 'New {things} are listed on their own screen.', {
              things: lower(leads),
            })}
          />
        </DashboardSection>

        <DashboardSection
          title={t('today.automations.title', 'Automation activity')}
          action={{ label: t('today.automations.action', 'Open automations'), to: '/automations' }}
        >
          <Nothing
            icon={Bot}
            iconName="Bot"
            text={t('today.automations.empty', 'What your automations did is on their own screen.')}
          />
        </DashboardSection>
      </div>
    </div>
  );
}

/** The empty state of a section that has no live read on this screen. */
function Nothing({
  icon,
  iconName,
  text,
}: {
  icon: ComponentType<{ className?: string }>;
  iconName: string;
  text: string;
}) {
  return (
    <EmptyState className="py-6" data-state="empty">
      <EmptyStateIcon>
        <Icon icon={icon} name={iconName} />
      </EmptyStateIcon>
      <EmptyStateTitle className="text-[length:var(--text-base)]">
        {t('today.empty.title', 'Not shown here yet')}
      </EmptyStateTitle>
      <EmptyStateDescription>{text}</EmptyStateDescription>
    </EmptyState>
  );
}
