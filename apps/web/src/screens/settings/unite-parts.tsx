// Small shared pieces of the Unite settings (M3-12): the health badge and banner, and where a time is read.
// Health is told in words and an icon, never by colour alone. The words say what is known: `unhealthy` is set only
// when Unite refused the saved sign-in details, so that is what it says.
import { Building2, CircleAlert, CircleCheck, CirclePause, FlaskConical, Power } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { formatDateTime } from '@/lib/format';
import { useLocations } from '@/records/lookups';
import { t } from '@/records/t';
import type { ConnectionDetail } from './unite-data';
import { type HealthKind, placeLocationId } from './unite-rules';

const BADGE: Record<
  HealthKind,
  { variant: NonNullable<BadgeProps['variant']>; icon: typeof CircleCheck; name: string }
> = {
  healthy: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
  failing: { variant: 'danger', icon: CircleAlert, name: 'CircleAlert' },
  paused: { variant: 'warning', icon: CirclePause, name: 'CirclePause' },
  off: { variant: 'secondary', icon: Power, name: 'Power' },
};

export function healthWord(kind: HealthKind): string {
  switch (kind) {
    case 'healthy':
      return t('unite.health.healthy', 'Healthy');
    case 'failing':
      return t('unite.health.failing', 'Not working: sign-in refused');
    case 'paused':
      return t('unite.health.paused', 'Paused');
    case 'off':
      return t('unite.health.off', 'Turned off');
  }
}

export function HealthBadge({ kind }: { kind: HealthKind }) {
  const b = BADGE[kind];
  return (
    <Badge variant={b.variant} data-health={kind} className="gap-1.5">
      <Icon icon={b.icon} name={b.name} className="size-3.5" />
      {healthWord(kind)}
    </Badge>
  );
}

export function environmentWord(environment: 'sandbox' | 'production'): string {
  return environment === 'production'
    ? t('unite.environment.production', 'Production')
    : t('unite.environment.sandbox', 'Sandbox');
}

/**
 * The environment in words and an icon, never by colour alone: test data or real clinic data. Neutral on purpose: a
 * healthy Production connection is not a problem, so it must not read as a warning (the caution is in the create sheet).
 */
export function EnvironmentBadge({ environment }: { environment: 'sandbox' | 'production' }) {
  const live = environment === 'production';
  return (
    <Badge variant="outline" data-environment={environment} className="gap-1.5">
      <Icon
        icon={live ? Building2 : FlaskConical}
        name={live ? 'Building2' : 'FlaskConical'}
        className="size-3.5"
      />
      {live
        ? t('unite.environment.production.long', 'Production: real clinic data')
        : t('unite.environment.sandbox.long', 'Sandbox: test data only')}
    </Badge>
  );
}

/**
 * The banner on a connection that is not healthy: what is happening and what to do. Nothing for a healthy one. On the
 * list, `title` names which connection (or how many) so the banner is not read as being about all of them.
 */
export function HealthBanner({ kind, title }: { kind: HealthKind; title?: string }) {
  if (kind === 'healthy') return null;
  const text: Record<Exclude<HealthKind, 'healthy'>, { title: string; body: string }> = {
    failing: {
      title: t('unite.banner.failing.title', 'Unite refused the saved sign-in details'),
      body: t(
        'unite.banner.failing.body',
        'Nothing is being read from or written to Unite. Replace the credentials, then resume the connection.',
      ),
    },
    paused: {
      title: t('unite.banner.paused.title', 'This connection is paused'),
      body: t('unite.banner.paused.body', 'Nothing is read from or written to Unite until you resume it.'),
    },
    off: {
      title: t('unite.banner.off.title', 'This connection is turned off'),
      body: t('unite.banner.off.body', 'Nothing is read from or written to Unite.'),
    },
  };
  const b = BADGE[kind];
  const tone = kind === 'failing' ? 'danger' : 'warning';
  return (
    <div
      role="status"
      data-state={kind === 'failing' ? 'unhealthy' : kind}
      className={
        tone === 'danger'
          ? 'flex items-start gap-3 rounded-[var(--radius-panel)] border border-[color-mix(in_srgb,var(--color-danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_8%,transparent)] p-4'
          : 'flex items-start gap-3 rounded-[var(--radius-panel)] border border-[color-mix(in_srgb,var(--color-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_8%,transparent)] p-4'
      }
    >
      <Icon
        icon={b.icon}
        name={b.name}
        className={`mt-0.5 size-5 shrink-0 ${tone === 'danger' ? 'text-[var(--color-danger)]' : 'text-[var(--color-warning)]'}`}
      />
      <div className="min-w-0">
        <p className="font-medium text-[var(--color-ink)]">{title ?? text[kind].title}</p>
        <p className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]">{text[kind].body}</p>
      </div>
    </div>
  );
}

/**
 * A time in the region format of the connection's Location (its first bound one; with none, the tenant's first
 * Location), through the shared date helper: the zone and the order of day and month are the Location's.
 */
export function useWhen(detail: Pick<ConnectionDetail, 'locations'> | undefined) {
  const lookup = useLocations();
  const place = lookup.placeFor(placeLocationId((detail?.locations ?? []).map((b) => b.location_id)));
  return (iso: string | null): string | null => (iso ? formatDateTime(iso, place) : null);
}

/** A name and its value as a labelled pair, for the facts of a connection. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-[length:var(--text-xs)] text-[var(--color-muted)]">{label}</dt>
      <dd className="min-w-0 break-words text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {children}
      </dd>
    </div>
  );
}

/** An ID shown as one: monospace, left to right even in a right-to-left page, and never styled as a secret. */
export function IdText({ children }: { children: string }) {
  return (
    <code
      dir="ltr"
      className="break-all rounded-[var(--radius-control)] bg-[var(--color-canvas)] px-1.5 py-0.5 text-[length:var(--text-sm)] text-[var(--color-ink)]"
    >
      {children}
    </code>
  );
}
