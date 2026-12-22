import {
  Bell,
  Calendar,
  CheckCircle2,
  Clock,
  Inbox,
  MessageSquare,
  Phone,
  TrendingUp,
  Users,
  Zap,
} from 'lucide-react';
import { DashboardGrid, DashboardSection, StatCard } from '@/components/patterns/dashboard-section';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';
import { FirstRunChecklist } from './first-run';

export function Component() {
  return (
    <div className="flex flex-col gap-6 p-6">
      {/* Greeting */}
      <div>
        <h1
          id="today-title"
          tabIndex={-1}
          className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
        >
          {t('today.title', 'Today')}
        </h1>
        <p className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'today.subtitle',
            'This is a preview layout with sample numbers. Live counts for leads, conversations and automations are not wired up yet.',
          )}
        </p>
      </div>

      <FirstRunChecklist />

      {/* Stat cards */}
      <DashboardGrid>
        <StatCard icon={Users} iconName="Users" label="New leads" value={12} trend="+3" />
        <StatCard icon={MessageSquare} iconName="MessageSquare" label="Active conversations" value={8} />
        <StatCard icon={CheckCircle2} iconName="CheckCircle2" label="Qualified leads" value={5} trend="+2" />
        <StatCard icon={Calendar} iconName="Calendar" label="Upcoming meetings" value={3} />
        <StatCard icon={Bell} iconName="Bell" label="Follow-ups due" value={7} variant="warning" />
        <StatCard icon={Zap} iconName="Zap" label="Automations run" value={24} />
      </DashboardGrid>

      {/* Two-column layout */}
      <div className="grid gap-6 lg:grid-cols-5">
        <div className="lg:col-span-3">
          <DashboardSection title="Lead pipeline" action={{ label: 'Open board' }}>
            <div className="flex flex-col gap-2">
              <PipelineRow label="New" value={4} max={12} />
              <PipelineRow label="Discovery" value={3} max={12} />
              <PipelineRow label="Qualifying" value={2} max={12} />
              <PipelineRow label="Qualified" value={5} max={12} />
              <PipelineRow label="Proposal sent" value={1} max={12} />
              <PipelineRow label="Meeting booked" value={3} max={12} color="accent" />
              <PipelineRow label="Won" value={2} max={12} color="success" />
              <PipelineRow label="Lost" value={1} max={12} color="danger" />
            </div>
          </DashboardSection>
        </div>

        <div className="lg:col-span-2">
          <DashboardSection title="Lead sources" subtitle="By first-contact channel">
            <div className="flex flex-col gap-2.5">
              <SourceRow
                icon={Phone}
                iconName="Phone"
                label="Phone"
                count={5}
                pct={38}
                color="var(--color-accent)"
              />
              <SourceRow
                icon={MessageSquare}
                iconName="MessageSquare"
                label="WhatsApp"
                count={4}
                pct={31}
                color="var(--color-success)"
              />
              <SourceRow
                icon={Inbox}
                iconName="Inbox"
                label="Website"
                count={2}
                pct={15}
                color="var(--color-info)"
              />
              <SourceRow
                icon={Users}
                iconName="Users"
                label="Walk-in"
                count={1}
                pct={8}
                color="var(--color-warning)"
              />
              <SourceRow
                icon={TrendingUp}
                iconName="TrendingUp"
                label="Referral"
                count={1}
                pct={8}
                color="var(--color-muted)"
              />
            </div>
          </DashboardSection>
        </div>
      </div>

      {/* Three-column bottom */}
      <div className="grid gap-6 lg:grid-cols-3">
        <DashboardSection title="Recent conversations" action={{ label: 'View all' }}>
          <div className="flex flex-col gap-3">
            <ConversationRow
              name="Aisha K."
              message="Your appointment has been confirmed for tomorrow"
              time="19m ago"
              status="Waiting for customer"
            />
            <ConversationRow
              name="Rahul M."
              message="Can I reschedule my cleaning to next week?"
              time="42m ago"
              status="Needs reply"
            />
            <ConversationRow
              name="Priya S."
              message="Thank you for the quote. I will get back"
              time="1h ago"
              status="Follow-up"
            />
          </div>
        </DashboardSection>

        <DashboardSection title="Follow-ups due" subtitle="Stops automatically when the lead replies">
          <div className="flex flex-col gap-3">
            <FollowUpRow name="David L." reason="No reply to quote" due="Today" />
            <FollowUpRow name="Sara B." reason="Missed appointment" due="Today" />
            <FollowUpRow name="Omar H." reason="Payment pending" due="Tomorrow" />
          </div>
        </DashboardSection>

        <DashboardSection title="Automation activity" subtitle="Latest events from the outbox">
          <div className="flex flex-col gap-2.5">
            <ActivityRow action="Appointment confirmed" contact="Aisha K." time="19m ago" />
            <ActivityRow action="Welcome message sent" contact="New lead via website" time="42m ago" />
            <ActivityRow action="Follow-up reminder" contact="David L." time="1h ago" />
            <ActivityRow action="Booking confirmation" contact="Rahul M." time="2h ago" />
            <ActivityRow action="Lead assigned" contact="Priya S." time="3h ago" />
          </div>
        </DashboardSection>
      </div>
    </div>
  );
}

/* ---- Page-specific sub-components ---- */

function PipelineRow({
  label,
  value,
  max,
  color = 'default',
}: {
  label: string;
  value: number;
  max: number;
  color?: 'default' | 'accent' | 'success' | 'danger';
}) {
  const pct = Math.round((value / max) * 100);
  const barColors: Record<string, string> = {
    default: 'bg-[color-mix(in_srgb,var(--color-accent)_20%,transparent)]',
    accent: 'bg-[var(--color-accent)]',
    success: 'bg-[var(--color-success)]',
    danger: 'bg-[color-mix(in_srgb,var(--color-danger)_40%,transparent)]',
  };

  return (
    <div className="flex items-center gap-3">
      <span className="w-28 shrink-0 text-[length:var(--text-xs)] text-[var(--color-muted)]">{label}</span>
      <div className="flex-1">
        <div className="h-5 overflow-hidden rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-line)_50%,transparent)]">
          <div
            className={`h-full rounded-[var(--radius-control)] transition-[width] duration-[var(--duration-normal)] ${barColors[color]}`}
            style={{ width: `${Math.max(pct, 2)}%` }}
          />
        </div>
      </div>
      <span className="w-6 text-end text-[length:var(--text-xs)] font-medium tabular-nums text-[var(--color-ink)]">
        {value}
      </span>
    </div>
  );
}

function SourceRow({
  icon,
  iconName,
  label,
  count,
  pct,
  color,
}: {
  icon: typeof Phone;
  iconName: string;
  label: string;
  count: number;
  pct: number;
  color: string;
}) {
  return (
    <div className="flex items-center gap-3">
      <span className="size-2 shrink-0 rounded-[var(--radius-full)]" style={{ backgroundColor: color }} />
      <Icon icon={icon} name={iconName} className="size-3.5 text-[var(--color-muted)]" />
      <span className="flex-1 text-[length:var(--text-sm)] text-[var(--color-ink)]">{label}</span>
      <span className="text-[length:var(--text-sm)] font-medium tabular-nums text-[var(--color-ink)]">
        {count}
      </span>
      <span className="w-8 text-end text-[length:var(--text-xs)] tabular-nums text-[var(--color-muted)]">
        {pct}%
      </span>
    </div>
  );
}

function ConversationRow({
  name,
  message,
  time,
  status,
}: {
  name: string;
  message: string;
  time: string;
  status: string;
}) {
  const statusVariant =
    status === 'Needs reply' ? 'warning' : status === 'Follow-up' ? 'secondary' : 'default';

  return (
    <div className="flex items-start gap-3">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-full)] bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] text-[length:var(--text-xs)] font-medium text-[var(--color-accent)]">
        {name.charAt(0)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">{name}</span>
          <Badge variant={statusVariant} className="text-[length:10px]">
            {status}
          </Badge>
        </div>
        <p className="mt-0.5 truncate text-[length:var(--text-xs)] text-[var(--color-muted)]">{message}</p>
      </div>
      <span className="shrink-0 text-[length:var(--text-xs)] text-[var(--color-muted)]">{time}</span>
    </div>
  );
}

function FollowUpRow({ name, reason, due }: { name: string; reason: string; due: string }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-full)] bg-[color-mix(in_srgb,var(--color-warning)_12%,transparent)] text-[length:var(--text-xs)] font-medium text-[var(--color-warning)]">
        <Icon icon={Clock} name="Clock" className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">{name}</span>
        <p className="mt-0.5 text-[length:var(--text-xs)] text-[var(--color-muted)]">{reason}</p>
      </div>
      <Badge variant={due === 'Today' ? 'warning' : 'default'}>{due}</Badge>
    </div>
  );
}

function ActivityRow({ action, contact, time }: { action: string; contact: string; time: string }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex size-6 shrink-0 items-center justify-center rounded-[var(--radius-full)] bg-[color-mix(in_srgb,var(--color-success)_12%,transparent)]">
        <Icon icon={Zap} name="Zap" className="size-3 text-[var(--color-success)]" />
      </div>
      <div className="min-w-0 flex-1">
        <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">{action}</span>
        <span className="mx-1 text-[length:var(--text-xs)] text-[var(--color-muted)]">·</span>
        <span className="text-[length:var(--text-xs)] text-[var(--color-muted)]">{contact}</span>
      </div>
      <span className="shrink-0 text-[length:var(--text-xs)] text-[var(--color-muted)]">{time}</span>
    </div>
  );
}
