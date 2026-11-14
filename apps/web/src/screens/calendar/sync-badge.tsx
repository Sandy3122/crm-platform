// The badge for a booking that is not in step with Unite (M3-13): an icon and words, never colour alone, in the sheet
// and (icon first) on the grid's blocks. Nothing is drawn for `in_sync` or for a booking with no external link.
import { CircleAlert, CircleHelp, Clock } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { type SyncKind, type SyncState, syncKind, syncLabel } from './sync-state';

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
