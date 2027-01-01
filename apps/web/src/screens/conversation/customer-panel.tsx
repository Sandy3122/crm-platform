// The customer panel beside the thread (M15-IX-7): who the conversation is with, read through the Contact routes that
// already exist (GET /v1/contacts/{id}, its tags, leads and deals), so the same permission and field rules apply: a field
// the API left out is not drawn, and a list the caller may not read (403) leaves its section out altogether. The keys
// are the Contact screens' own, so the panel and the Contact pages share one cache entry; ids only, never a name.
// A conversation with no Contact offers the existing ways to link one: "Pick the customer" for a held thread, and for a
// Contact "Link to a lead". Every text here is the person's data: it never reaches an address, a title or storage.
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, UserRoundSearch } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { StatusBadge } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { textLink } from '@/records/link-style';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { type RecordRead, readRecord } from '@/records/read';
import { lower, t } from '@/records/t';
import { type Conversation, isRefused, useThread } from './data';
import { detachedWords, Patient } from './words';

const PickPatientDialog = lazy(() => import('./overlays').then((m) => ({ default: m.PickPatientDialog })));
const LinkLeadDialog = lazy(() => import('./overlays').then((m) => ({ default: m.LinkLeadDialog })));

type Contact = components['schemas']['Contact'];

/** rows shown per list; the rest are one click away on the Contact's own tab */
const SHOWN = 3;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-b border-[var(--color-line)] px-4 py-3 last:border-b-0">
      <h4 className="text-[length:var(--text-xs)] font-medium text-[color:var(--color-muted)]">{title}</h4>
      {children}
    </section>
  );
}

const muted = 'text-[length:var(--text-sm)] text-[color:var(--color-muted)]';

/** A list that failed for another reason than a refusal: said in words, with a way to try again. */
function ListProblem({ onRetry }: { onRetry: () => void }) {
  return (
    <p className={cn(muted, 'flex flex-wrap items-center gap-x-2')}>
      {t('inbox.customer.listError', 'This could not be loaded.')}
      <Button variant="link" size="sm" className="h-auto px-0" onPress={onRetry}>
        {t('states.error.retry', 'Try again')}
      </Button>
    </p>
  );
}

const refusedOrGone = (error: unknown) =>
  error instanceof ApiError && (isRefused(error) || error.status === 410);

function Tags({ contactId }: { contactId: string }) {
  const tags = useQuery({
    queryKey: ['contacts', contactId, 'tags'],
    retry: false,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/contacts/{id}/tags', { params: { path: { id: contactId } } }))).data,
  });
  if (tags.isError && refusedOrGone(tags.error)) return null;
  return (
    <Section title={t('inbox.customer.tags', '{Contact} tags', { Contact: entityLabel('contact', 'one') })}>
      {tags.isPending ? (
        <Skeleton className="h-5 w-2/3" />
      ) : tags.isError ? (
        <ListProblem onRetry={() => void tags.refetch()} />
      ) : tags.data.length === 0 ? (
        <p className={muted}>{t('inbox.customer.tags.none', 'No tags')}</p>
      ) : (
        <ul className="flex flex-wrap gap-1.5">
          {tags.data.map((tag) => (
            <li key={tag.tag_id}>
              <Badge variant="outline">{tag.label}</Badge>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Leads({ contactId, linkedId }: { contactId: string; linkedId: string | null }) {
  // the same key and read as the Contact's Leads tab (contact/leads.tsx)
  const list = useCursorList({
    key: ['contacts', contactId, 'inquiries'],
    fetcher: (cursor) =>
      api().GET('/v1/contacts/{id}/inquiries', {
        params: { path: { id: contactId }, query: cursor ? { cursor } : {} },
      }),
  });
  const stages = useStages();
  if (list.isError && refusedOrGone(list.error)) return null;
  const rows = list.rows.slice(0, SHOWN);
  const more = list.rows.length > SHOWN || list.hasNextPage;
  return (
    <Section title={entityLabel('inquiry', 'many')}>
      {list.isPending || stages.isLoading ? (
        <Skeleton className="h-5 w-3/4" />
      ) : list.isError ? (
        <ListProblem onRetry={() => void list.refetch()} />
      ) : rows.length === 0 ? (
        <p className={muted}>
          {t('inbox.customer.leads.none', 'No {leads} yet', {
            leads: lower(entityLabel('inquiry', 'many')),
          })}
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {rows.map((lead) => (
            <li key={lead.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Link
                to={recordPath('inquiry', lead.id)}
                className={cn(textLink, 'text-[length:var(--text-sm)]')}
              >
                {stages.nameOf(lead.stage_id) ?? unknownStage()}
              </Link>
              <StatusBadge status={lead.outcome} />
              {lead.id === linkedId ? (
                <Badge variant="outline">{t('inbox.customer.leads.linked', 'This conversation')}</Badge>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {more ? (
        <Link
          to={recordPath('contact', contactId, 'leads')}
          className={cn(textLink, 'self-start text-[length:var(--text-sm)]')}
        >
          {t('inbox.customer.viewAll', 'View all')}
        </Link>
      ) : null}
    </Section>
  );
}

function Deals({ contactId }: { contactId: string }) {
  // the same key and read as the Contact's Deals tab (contact/deals.tsx)
  const list = useCursorList({
    key: ['contacts', contactId, 'deals'],
    fetcher: (cursor) =>
      api().GET('/v1/contacts/{id}/deals', {
        params: { path: { id: contactId }, query: cursor ? { cursor } : {} },
      }),
  });
  const locations = useLocations();
  if (list.isError && refusedOrGone(list.error)) return null;
  const rows = list.rows.slice(0, SHOWN);
  const more = list.rows.length > SHOWN || list.hasNextPage;
  return (
    <Section title={entityLabel('deal', 'many')}>
      {list.isPending ? (
        <Skeleton className="h-5 w-3/4" />
      ) : list.isError ? (
        <ListProblem onRetry={() => void list.refetch()} />
      ) : rows.length === 0 ? (
        <p className={muted}>
          {t('inbox.customer.deals.none', 'No {deals} yet', { deals: lower(entityLabel('deal', 'many')) })}
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {rows.map((deal) => (
            <li key={deal.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Link to={recordPath('deal', deal.id)} className={cn(textLink, 'text-[length:var(--text-sm)]')}>
                {/* the amount is left out by the API for people who may not read revenue: the record word instead */}
                {deal.amount_minor === undefined || deal.currency === undefined
                  ? entityLabel('deal', 'one')
                  : formatMoney(deal.amount_minor, deal.currency, locations.placeFor(deal.location_id))}
              </Link>
              <StatusBadge status={deal.outcome} />
            </li>
          ))}
        </ul>
      )}
      {more ? (
        <Link
          to={recordPath('contact', contactId, 'deals')}
          className={cn(textLink, 'self-start text-[length:var(--text-sm)]')}
        >
          {t('inbox.customer.viewAll', 'View all')}
        </Link>
      ) : null}
    </Section>
  );
}

function ContactDetails({ contactId, thread }: { contactId: string; thread: Conversation }) {
  const locations = useLocations();
  const [linking, setLinking] = useState(false);
  // the Contact page's own key and read (useRecord in contact/shared.tsx), without its move of the address on a merge:
  // the inbox stays where it is and the panel shows the Contact that the merge kept
  const read = useQuery<RecordRead<Contact>>({
    queryKey: ['contacts', contactId],
    queryFn: () =>
      readRecord('contacts', contactId, (id) => api().GET('/v1/contacts/{id}', { params: { path: { id } } })),
  });
  const contactWord = lower(entityLabel('contact', 'one'));
  const leadWord = lower(entityLabel('inquiry', 'one'));
  if (read.isPending) {
    return (
      <div aria-hidden="true" className="flex flex-col gap-3 p-4">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  if (read.isError) {
    return refusedOrGone(read.error) ? (
      <p className={cn(muted, 'p-4')}>
        {t('inbox.customer.refused', 'You cannot see the details of this {contact}.', {
          contact: contactWord,
        })}
      </p>
    ) : (
      <div className="p-4">
        <ListProblem onRetry={() => void read.refetch()} />
      </div>
    );
  }
  const contact = read.data.record;
  const shownId = contact.id;
  const points = contact.contact_points ?? [];
  const location =
    contact.location_id === undefined || contact.location_id === null
      ? undefined
      : locations.nameOf(contact.location_id);
  return (
    <>
      <div className="flex flex-col gap-2 border-b border-[var(--color-line)] px-4 py-3">
        <h3
          className="break-words text-[length:var(--text-base)] font-semibold text-[color:var(--color-ink)]"
          dir="auto"
        >
          {contact.name}
        </h3>
        {points.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {points.map((point) => (
              <li key={point.id} className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
                  {point.kind === 'phone'
                    ? t('contacts.point.phone', 'Phone')
                    : t('contacts.point.email', 'E-mail')}
                </span>
                {/* the server's `display`, in the Location's format: never formatted in the browser */}
                <span
                  className="min-w-0 break-all text-[length:var(--text-sm)] text-[color:var(--color-ink)]"
                  dir="auto"
                >
                  {point.display}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {location ? (
          <p className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
              {t('contacts.detail.location', 'Location')}
            </span>
            <span className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">{location}</span>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1">
          <Link
            to={recordPath('contact', shownId)}
            data-action="open-contact"
            className={cn(textLink, 'inline-flex items-center gap-1 text-[length:var(--text-sm)]')}
          >
            {t('inbox.customer.open', 'Open {contact}', { contact: contactWord })}
            <Icon icon={ArrowUpRight} name="ArrowUpRight" className="size-3.5 rtl:-scale-x-100" />
          </Link>
          {thread.identity_state === 'resolved' ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto px-0"
              data-action="panel-link-lead"
              onPress={() => setLinking(true)}
            >
              {thread.inquiry_id
                ? t('inbox.link.change', 'Change the linked {lead}', { lead: leadWord })
                : t('inbox.link.open', 'Link to a {lead}', { lead: leadWord })}
            </Button>
          ) : null}
        </div>
      </div>
      <Tags contactId={shownId} />
      <Leads contactId={shownId} linkedId={thread.inquiry_id} />
      <Deals contactId={shownId} />
      {linking ? (
        <Suspense fallback={null}>
          <LinkLeadDialog
            id={thread.id}
            contactId={contactId}
            linkedId={thread.inquiry_id}
            onClose={() => setLinking(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/** The body of the panel for one conversation: the inline pane and the narrow-screen drawer both draw this. */
export function CustomerPanel({ conversationId }: { conversationId: string }) {
  // the thread's own read (the same query as the thread pane: no second request)
  const read = useThread(conversationId);
  const locations = useLocations();
  const [picking, setPicking] = useState(false);
  if (read.isPending) {
    return (
      <div aria-hidden="true" className="flex flex-col gap-3 p-4">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  // the thread pane says what went wrong; the panel has nothing to show
  if (read.isError) return null;
  const thread = read.data.record;
  if (thread.identity_state === 'detached') return <p className={cn(muted, 'p-4')}>{detachedWords()}</p>;
  if (thread.contact_id === null) {
    const held = thread.identity_state === 'held_for_staff';
    return (
      <div className="flex flex-col items-start gap-3 p-4">
        <p className={muted}>
          {t('inbox.customer.none', 'This conversation is not linked to a {contact} yet.', {
            contact: lower(entityLabel('contact', 'one')),
          })}
        </p>
        {held ? (
          <Button size="sm" variant="outline" data-action="panel-pick" onPress={() => setPicking(true)}>
            <Icon icon={UserRoundSearch} name="UserRoundSearch" className="size-4" />
            {t('inbox.customer.link', 'Link to a {contact}', {
              contact: lower(entityLabel('contact', 'one')),
            })}
          </Button>
        ) : null}
        {picking ? (
          <Suspense fallback={null}>
            <PickPatientDialog
              id={thread.id}
              place={locations.placeFor(thread.location_id)}
              // the thread's heading takes the name from the list, which the pick reads again
              onPicked={() => {}}
              onClose={() => setPicking(false)}
            />
          </Suspense>
        ) : null}
      </div>
    );
  }
  return <ContactDetails contactId={thread.contact_id} thread={thread} />;
}

/** "Customer details": the panel's title and the name of the button that shows it. */
export const customerPanelTitle = (): string =>
  t('inbox.customer.title', '{person} details', { person: Patient() });
