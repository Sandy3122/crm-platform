// What a lead or a WhatsApp conversation says about the website visit it came from (M15-S7-5, PADR-105): the website's own
// visitor ID, the reference code the chat carried, and one label, "New" or "Returning" with its reason. The staff use the ID to
// find the person in the other tracker. Both pieces come from the API only for a person who may see ad data; they are drawn
// only when the API sent them (`website_match`, `returning`), so a lead made before this existed, or seen by a person without
// that right, shows nothing here and no gap. The values are never put in an address, a title, storage or a log.
// The record must come from the single read (GET of one lead or one conversation): lists and write answers never carry them.
import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { components } from '@/api/schema.gen';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { FieldList } from '@/records/display';
import { textLink } from '@/records/link-style';
import { lower, t } from '@/records/t';
import { CopyValue } from '@/screens/settings/webhooks-parts';

export type WebsiteMatch = components['schemas']['WebsiteMatch'];
export type LeadReturning = components['schemas']['LeadReturning'];

const KINDS = new Set(['new', 'known_number', 'same_visitor']);

/** The label of a record, when the API sent one in a shape this page knows (an older or newer answer shows nothing). */
export function returningOf(record: object): LeadReturning | null {
  const r = (record as { returning?: unknown }).returning;
  if (typeof r !== 'object' || r === null) return null;
  const kind = (r as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || !KINDS.has(kind)) return null;
  const earlier = (r as { same_visitor_lead_id?: unknown }).same_visitor_lead_id;
  return {
    kind: kind as LeadReturning['kind'],
    same_visitor_lead_id: typeof earlier === 'string' ? earlier : null,
  };
}

/** Whether there is anything to say: an ID, a reference code or a label. */
export const hasWebsiteMatch = (
  match: WebsiteMatch | null | undefined,
  returning: LeadReturning | null | undefined,
): boolean => Boolean(match?.site_visitor_id || match?.whatsapp_ref || returning);

const idLabel = () => t('records.match.visitorId', 'Website visitor ID');
const refLabel = () => t('records.match.ref', 'WhatsApp reference');
// what is copied, in a sentence: the first word is lower case, WhatsApp keeps its capitals
const idWhat = () => t('records.match.visitorId.what', 'website visitor ID');
const refWhat = () => t('records.match.ref.what', 'WhatsApp reference');
const labelTitle = () => t('records.match.returning', 'New or returning');

function returningWords(kind: LeadReturning['kind']): { badge: string; reason: string | null } {
  const lead = lower(entityLabel('inquiry', 'one'));
  if (kind === 'new') return { badge: t('records.match.new', 'New'), reason: null };
  if (kind === 'known_number')
    return {
      badge: t('records.match.returning.badge', 'Returning'),
      reason: t('records.match.returning.known', 'This phone number was already known.'),
    };
  return {
    badge: t('records.match.returning.badge', 'Returning'),
    reason: t('records.match.returning.visitor', 'Same website visitor as an earlier {lead}.', { lead }),
  };
}

/** The label: a word in a badge, with the reason beside it, and a link to the earlier lead when the API names one. */
export function ReturningLabel({ returning }: { returning: LeadReturning }) {
  const { badge, reason } = returningWords(returning.kind);
  const earlier = returning.same_visitor_lead_id;
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1" data-returning={returning.kind}>
      <Badge variant={returning.kind === 'new' ? 'secondary' : 'outline'}>{badge}</Badge>
      {reason ? <span className="font-normal">{reason}</span> : null}
      {earlier ? (
        <Link to={recordPath('inquiry', earlier)} className={`${textLink} font-normal`}>
          {t('records.match.earlier', 'See the earlier {lead}', {
            lead: lower(entityLabel('inquiry', 'one')),
          })}
        </Link>
      ) : null}
    </span>
  );
}

/** A small Copy button named for what it copies. It says "Copied" for a moment, in words as well as the icon. */
function CopyIcon({ value, what }: { value: string; what: string }) {
  const [done, setDone] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setDone('copied');
    } catch {
      setDone('failed');
    }
    timer.current = window.setTimeout(() => setDone('idle'), 2500);
  };
  return (
    <span className="inline-flex items-center gap-1">
      <Button
        variant="ghost"
        size="icon"
        onPress={() => void copy()}
        aria-label={t('records.match.copy', 'Copy {what}', { what })}
      >
        <Icon
          icon={done === 'copied' ? Check : Copy}
          name={done === 'copied' ? 'Check' : 'Copy'}
          className="size-4"
        />
      </Button>
      <span role="status" className="text-[length:var(--text-xs)] font-normal text-[var(--color-muted)]">
        {done === 'copied'
          ? t('records.match.copied', 'Copied')
          : done === 'failed'
            ? t('records.match.copyFailed', 'Could not copy')
            : ''}
      </span>
    </span>
  );
}

const Value = ({ value, what }: { value: string; what: string }) => (
  <span className="flex flex-wrap items-center gap-1">
    <bdi dir="ltr" className="break-all">
      {value}
    </bdi>
    <CopyIcon value={value} what={what} />
  </span>
);

/** The section of the lead page. Drawn only when there is something to say. */
export function WebsiteMatchSection({
  match,
  returning,
}: {
  match: WebsiteMatch | null | undefined;
  returning: LeadReturning | null | undefined;
}) {
  if (!hasWebsiteMatch(match, returning)) return null;
  return (
    <RecordSection title={t('records.match.title', 'Website visitor')} data-section="website-match">
      <FieldList
        fields={[
          {
            key: 'returning',
            label: labelTitle(),
            value: returning ? <ReturningLabel returning={returning} /> : undefined,
          },
          {
            key: 'visitor',
            label: idLabel(),
            value: match?.site_visitor_id ? (
              <CopyValue value={match.site_visitor_id} label={idWhat()} />
            ) : undefined,
          },
          {
            key: 'ref',
            label: refLabel(),
            value: match?.whatsapp_ref ? (
              <CopyValue value={match.whatsapp_ref} label={refWhat()} />
            ) : undefined,
          },
        ]}
      />
    </RecordSection>
  );
}

/** The same, as one quiet line under the title of a conversation. */
export function WebsiteMatchLine({
  match,
  returning,
}: {
  match: WebsiteMatch | null | undefined;
  returning: LeadReturning | null | undefined;
}) {
  if (!hasWebsiteMatch(match, returning)) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[length:var(--text-sm)] text-[var(--color-ink)]"
      data-part="website-match"
    >
      {returning ? <ReturningLabel returning={returning} /> : null}
      {match?.site_visitor_id ? (
        <span className="flex flex-wrap items-center gap-1">
          <span className="text-[var(--color-muted)]">{idLabel()}:</span>
          <Value value={match.site_visitor_id} what={idWhat()} />
        </span>
      ) : null}
      {match?.whatsapp_ref ? (
        <span className="flex flex-wrap items-center gap-1">
          <span className="text-[var(--color-muted)]">{refLabel()}:</span>
          <Value value={match.whatsapp_ref} what={refWhat()} />
        </span>
      ) : null}
    </div>
  );
}
