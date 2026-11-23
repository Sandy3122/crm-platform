// Settings > Integrations > Overview (UI1-11, first slice). The hub: one card per connector, grouped, in the layout
// of a connector hub (name, what it does, status, one action). No connector has a configuration API yet, so every
// card says "Not available yet" and names the milestone that builds it; it offers no button that would do nothing
// and never shows "Connected". When the server reports a state per connector, that state replaces the badge here
// (WhatsApp does since M4-10).
// A connector that has a Settings page (Unite EMR, M3-12) links to it and reads its own state there; the hub itself
// still never says "Connected" for it. WhatsApp's card shows the state the connection list reports (and only then): see
// WhatsAppState below. Secrets will be write-only on the connector pages (shown as "Set", never returned): see LEADSAKA_ADAPTATION.md §6.
import { Plug } from 'lucide-react';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { t } from '@/records/t';
import { SettingsPage } from './frame';
import { CONNECTORS, type ConnectorGroup, groupedConnectors } from './integrations-catalogue';
import { useConnections } from './whatsapp-data';
import { overviewState } from './whatsapp-rules';

function groupWord(group: ConnectorGroup): string {
  switch (group) {
    case 'clinic':
      return t('integrations.group.clinic', 'Clinic systems');
    case 'messaging':
      return t('integrations.group.messaging', 'Messaging');
    case 'capture':
      return t('integrations.group.capture', 'Forms and ads');
    case 'calls':
      return t('integrations.group.calls', 'Calls');
    case 'email':
      return t('integrations.group.email', 'Email');
    case 'developer':
      return t('integrations.group.developer', 'For developers');
    case 'ai':
      return t('integrations.group.ai', 'AI');
  }
}

/**
 * The badge of the WhatsApp card, from the connection list the server answered. While the list loads, or when it is
 * refused or fails, it says only "Set up in Settings": a state is never guessed.
 */
function WhatsAppState() {
  const list = useConnections({ quiet: true });
  const state = overviewState(list.data);
  switch (state.kind) {
    case 'unknown':
      return <Badge variant="secondary">{t('integrations.status.setUp', 'Set up in Settings')}</Badge>;
    case 'none':
      return (
        <Badge variant="secondary" data-state="none">
          {t('integrations.status.notConnected', 'Not connected')}
        </Badge>
      );
    case 'connected':
      return (
        <Badge variant="success" data-state="connected">
          {t('integrations.status.connected', 'Connected')}
        </Badge>
      );
    case 'paused':
      return (
        <Badge variant="warning" data-state="paused">
          {t('integrations.status.paused', 'Paused')}
        </Badge>
      );
    case 'attention':
      return (
        <Badge variant="warning" data-state="attention">
          {t('integrations.status.attention', 'Needs attention')}
        </Badge>
      );
  }
}

export function Component() {
  return (
    <SettingsPage
      title={t('integrations.title', 'Integrations')}
      description={t(
        'integrations.description',
        'Connect the systems your clinic already uses. Each one is set up here, and its keys stay on the server.',
      )}
      count={CONNECTORS.length}
    >
      <div className="flex flex-col gap-8">
        {groupedConnectors().map(({ group, items }) => (
          <section key={group} aria-labelledby={`group-${group}`} className="flex flex-col gap-3">
            <h2
              id={`group-${group}`}
              className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]"
            >
              {groupWord(group)}
            </h2>
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-3">
              {items.map((c) => (
                <li
                  key={c.id}
                  className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-[var(--color-accent)]">
                        <Icon icon={Plug} name="Plug" className="size-4" />
                      </span>
                      <h3 className="min-w-0 break-words font-medium text-[var(--color-ink)]">{c.name}</h3>
                    </div>
                    {c.id === 'whatsapp' ? (
                      <WhatsAppState />
                    ) : (
                      <Badge variant="secondary">
                        {c.page
                          ? t('integrations.status.setUp', 'Set up in Settings')
                          : t('integrations.status.unavailable', 'Not available yet')}
                      </Badge>
                    )}
                  </div>
                  <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {t(c.summary.id, c.summary.message)}
                  </p>
                  {c.page ? (
                    <Link
                      to={c.page}
                      className="w-fit rounded-[var(--radius-control)] text-[length:var(--text-sm)] font-medium text-[var(--color-accent)] underline-offset-4 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
                    >
                      {t('integrations.open', 'Open {name} settings', { name: c.name })}
                    </Link>
                  ) : (
                    <p className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
                      {c.milestone
                        ? t('integrations.planned', 'Planned: milestone {milestone}', {
                            milestone: c.milestone,
                          })
                        : t('integrations.notScheduled', 'Not scheduled yet')}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </SettingsPage>
  );
}
