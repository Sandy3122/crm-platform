// The badge for a booking that is not in step with Unite (M3-13): an icon and words, never colour alone, in the sheet
// and (icon first) on the grid's blocks. Nothing is drawn for `in_sync` or for a booking with no external link.

import { useQuery } from '@tanstack/react-query';
import { CircleAlert, CircleHelp, Clock } from 'lucide-react';
import { Link } from 'react-router';
import { api, unwrap } from '@/api/client';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import {
  askManagerWords,
  openQueueWords,
  type SyncKind,
  type SyncState,
  syncKind,
  syncLabel,
} from './sync-state';

const LOOK = {
  waiting_for_unite: { icon: Clock, name: 'Clock', variant: 'secondary' },
  needs_attention: { icon: CircleAlert, name: 'CircleAlert', variant: 'warning' },
  missing_in_external: { icon: CircleHelp, name: 'CircleHelp', variant: 'warning' },
} as const;

export const syncIcon = (kind: SyncKind) => LOOK[kind];

/** The sheet's badge: icon and the words. */
export function SyncBadge({ state }: { state: SyncState | undefined }) {
  const kind = syncKind(state);
  if (!kind) return null;
  const look = LOOK[kind];
  return (
    <Badge variant={look.variant} data-sync={kind} className="gap-1.5">
      <Icon icon={look.icon} name={look.name} className="size-3.5" />
      {syncLabel(kind)}
    </Badge>
  );
}

const ATTENTION_PATH = '/settings/integrations/attention';

/**
 * Where to decide what to do with a booking that needs a person. The client has no permissions source, so the one
 * enforcement point is asked: the queue's own list route (it needs `integrations.view`, the same as the page) with
 * `limit=1`. An answer means the person can open the page, so a link; a refusal or a failure means they cannot be
 * sent there, so the line says to ask a manager. Nothing is shown while the answer is awaited. The answer is kept in
 * memory only, under the queue's own key, and emptied with the rest of the client state.
 */
export function SyncDestination({ state }: { state: SyncState | undefined }) {
  const kind = syncKind(state);
  const needsPerson = kind === 'needs_attention' || kind === 'missing_in_external';
  const probe = useQuery({
    queryKey: ['unite-attention', 'access'],
    enabled: needsPerson,
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const page = await unwrap(
        await api().GET('/v1/integrations/unite/attention', { params: { query: { limit: 1 } } }),
      );
      return page.data.length;
    },
  });
  if (!needsPerson || probe.isPending) return null;
  return probe.isSuccess ? (
    <Link
      to={ATTENTION_PATH}
      data-sync-link
      className="rounded-[var(--radius-control)] text-[length:var(--text-sm)] font-medium text-[color:var(--color-accent)] underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      {openQueueWords()}
    </Link>
  ) : (
    <span data-sync-ask className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
      {askManagerWords()}
    </span>
  );
}
