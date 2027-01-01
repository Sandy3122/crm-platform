// M15-IB (owner, 2027-01-01): a WhatsApp chat whose Location has no number chosen for sending says so BEFORE anyone types,
// with the way to fix it. The thread answer does not carry it, so this reads the list the WhatsApp settings page reads
// (GET /v1/integrations/whatsapp/locations, `integrations.view`, the same query key, so a change there shows here). A person
// without that right gets a 403 and sees nothing here; a send that is refused still says it in words (words.ts). A warning
// only: nothing is blocked by it (owner's rule). Nothing of the thread is put in the address or the query key.
import { TriangleAlert } from 'lucide-react';
import { Link } from 'react-router';
import { Icon } from '@/components/ui/icon';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import { useLocationLinks } from '../settings/whatsapp-data';

/** Where the numbers of the Locations are chosen. */
export const SENDS_FROM_PATH = '/integrations/whatsapp';

/** `none`: this Location has no number to send from; `unknown`: still reading, or the caller may not read the list. */
export function useSendsFrom(locationId: string, channel: string): 'set' | 'none' | 'unknown' {
  const links = useLocationLinks();
  if (channel !== 'whatsapp' || !links.data) return 'unknown';
  return links.data.some((r) => r.location_id === locationId && r.connection_id) ? 'set' : 'none';
}

export function SendsFromLine({ locationId, channel }: { locationId: string; channel: string }) {
  if (useSendsFrom(locationId, channel) !== 'none') return null;
  return (
    <div
      // a standing line, read when the person reaches it (as the thread's other status lines)
      data-state="no-sending-number"
      className="flex items-start gap-3 border-b border-[var(--color-warning)] bg-[color-mix(in_srgb,var(--color-warning)_10%,var(--color-surface))] px-4 py-2 text-[length:var(--text-sm)] text-[color:var(--color-ink)]"
    >
      <Icon
        icon={TriangleAlert}
        name="TriangleAlert"
        className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
      />
      <p className="min-w-0 flex-1">
        {t(
          'inbox.sendsFrom.none',
          'This Location has no WhatsApp number chosen for sending, so replies from here cannot go out.',
        )}{' '}
        <Link to={SENDS_FROM_PATH} className={textLink} data-action="choose-sending-number">
          {t('inbox.sendsFrom.choose', 'Choose a number for this Location')}
        </Link>
      </p>
    </div>
  );
}
