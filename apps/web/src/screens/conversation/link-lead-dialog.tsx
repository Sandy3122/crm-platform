// "Link to a lead" (M16-06c): a dialog over the thread, a lazy chunk. It lists the open leads of the thread's customer and
// links one with PATCH /v1/conversations/{id} `{inquiry_id}` (If-Match, Idempotency-Key). The link copies the conversation's
// ad data and website visit into the lead's EMPTY places only; nothing the lead has is overwritten and its first source never
// changes (the server does this, PADR-101 amendment 7). Only people who may change leads fill them: for others the link alone
// is made, and the words say so. Ids only in keys and addresses: no name, number or message text.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ListBox, ListBoxItem, Text } from 'react-aria-components';
import { api, unwrap } from '@/api/client';
import { apiErrorFrom } from '@/api/errors';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { formatDate, formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { createKeyKeeper, isUnknownOutcome } from '@/records/write-rules';
import { sourceLabel } from '../lead/shared';
import { type ThreadRead, threadKey } from './data';
import { isStale, linkRefusalWords, patientWord, refusalCode, staleWords } from './words';

const PAGE = 50;
/** pages followed before the list says it is not complete (250 leads of one customer is far beyond real use) */
const MAX_PAGES = 5;

/** One page of the customer's leads (all outcomes; the dialog keeps the open ones). */
async function leadsPage(contactId: string, cursor: string | undefined) {
  return unwrap(
    await api().GET('/v1/contacts/{id}/inquiries', {
      params: { path: { id: contactId }, query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
    }),
  );
}

export default function LinkLeadDialog({
  id,
  contactId,
  linkedId,
  onClose,
}: {
  /** the conversation */
  id: string;
  /** the conversation's customer */
  contactId: string;
  /** the lead the conversation is linked to now, or null */
  linkedId: string | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const keys = useRef(createKeyKeeper());
  const stages = useStages();
  const locations = useLocations();
  const lead = lower(entityLabel('inquiry', 'one'));
  const leads = lower(entityLabel('inquiry', 'many'));
  const person = patientWord();

  // read when the dialog opens and never kept: the key holds ids only, and the list is not shown again from memory.
  // Every page is followed (up to MAX_PAGES), so "no open leads" is never said while a page is left unread.
  const list = useQuery({
    queryKey: ['conversations', 'link-leads', contactId],
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async () => {
      const open: Awaited<ReturnType<typeof leadsPage>>['data'] = [];
      let cursor: string | undefined;
      let more = false;
      for (let page = 0; page < MAX_PAGES + 1; page++) {
        if (page === MAX_PAGES) {
          more = true;
          break;
        }
        const result = await leadsPage(contactId, cursor);
        open.push(...result.data.filter((l) => l.outcome === 'open'));
        if (!result.next_cursor) break;
        cursor = result.next_cursor;
      }
      return { open, more };
    },
  });

  // a re-read of the thread (a stale version, a refused link) can show that the pick is the linked lead now
  useEffect(() => {
    if (picked !== null && picked === linkedId) setPicked(null);
  }, [picked, linkedId]);

  const submit = async () => {
    if (!picked || lock.current) return;
    lock.current = true;
    setPending(true);
    setMessage(null);
    try {
      // the live version, read when the button is pressed
      const etag = queryClient.getQueryData<ThreadRead>(threadKey(id))?.etag ?? null;
      if (!etag) {
        await queryClient.refetchQueries({ queryKey: threadKey(id), exact: true });
        setMessage(staleWords());
        return;
      }
      const body = { inquiry_id: picked };
      const result = await api().PATCH('/v1/conversations/{id}', {
        params: { path: { id }, header: { 'If-Match': etag, 'Idempotency-Key': keys.current.begin(body) } },
        body,
      });
      if (result.response.ok) {
        keys.current.settle('known');
        await queryClient.invalidateQueries({ queryKey: ['conversations'] });
        void queryClient.invalidateQueries({ queryKey: ['inquiries'] });
        toast(t('inbox.link.done', 'Linked to the {lead}', { lead }));
        onClose();
        return;
      }
      const error = await apiErrorFrom(result.response, result.error);
      keys.current.settle(isUnknownOutcome(error) ? 'unknown' : 'known');
      if (isStale(error)) {
        await queryClient.refetchQueries({ queryKey: threadKey(id), exact: true });
        setMessage(staleWords());
      } else {
        // a refused link means the thread changed under the page (its customer, its lead): read it again, as after a stale version
        if (refusalCode(error) === 'conversation_subject_mismatch')
          await queryClient.refetchQueries({ queryKey: threadKey(id), exact: true });
        setMessage(linkRefusalWords(error));
      }
    } catch (error) {
      keys.current.settle('unknown');
      setMessage(linkRefusalWords(error));
    } finally {
      lock.current = false;
      setPending(false);
    }
  };

  const rows = list.data?.open ?? [];
  const others = rows.filter((l) => l.id !== linkedId);
  // the lookups are awaited with the list, so a date is never drawn in the wrong zone and no row flashes "Unknown stage"
  const waiting = list.isPending || (list.isSuccess && (stages.isLoading || locations.isLoading));
  const ready = list.isSuccess && !waiting;
  const onlyLinked = ready && linkedId !== null && rows.length > 0 && others.length === 0;
  const choosable = ready && others.length > 0;

  return (
    <DialogContent
      isOpen
      isDismissable={false}
      isKeyboardDismissDisabled={pending}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('inbox.link.title', 'Link to a {lead}', { lead })}</DialogTitle>
        <DialogDescription>
          {t(
            'inbox.link.description',
            'Linking records which {lead} this conversation is about. The {lead} gets its empty ad and website visit details from it. Nothing it has is overwritten and its source does not change. If you may not change {leads}, only the link is made.',
            { lead, leads },
          )}
          {linkedId
            ? ` ${t('inbox.link.keepsValues', 'Changing the link does not take back what was already filled in: those values stay on the {lead}.', { lead })}`
            : null}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-6 pt-4">
        <FormErrorSummary message={message} />
        {waiting ? (
          <div className="flex flex-col gap-2" data-link-state="loading">
            <p role="status" className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              {t('inbox.link.loading', 'Loading the open {leads}', { leads })}
            </p>
            <div aria-hidden="true" className="flex flex-col gap-2">
              {['a', 'b', 'c'].map((k) => (
                <Skeleton key={k} className="h-10 w-full" />
              ))}
            </div>
          </div>
        ) : null}
        {list.isError ? <RecordProblem error={list.error} onRetry={() => void list.refetch()} /> : null}
        {ready && linkedId !== null && !onlyLinked ? (
          <p className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]" data-link-state="linked">
            {t(
              'inbox.link.current',
              'This conversation is linked to a {lead} now. Linking another moves it.',
              { lead },
            )}
          </p>
        ) : null}
        {onlyLinked ? (
          <p
            role="status"
            className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]"
            data-link-state="only-linked"
          >
            {t(
              'inbox.link.onlyLinked',
              'The only open {lead} of this {person} is the one this conversation is linked to now.',
              { lead, person },
            )}
          </p>
        ) : null}
        {ready && rows.length === 0 ? (
          <p
            role="status"
            className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]"
            data-link-state="empty"
          >
            {t('inbox.link.empty', 'This {person} has no open {leads} to link.', { person, leads })}
          </p>
        ) : null}
        {choosable ? (
          <ListBox
            aria-label={t('inbox.link.list', 'Open {leads}', { leads })}
            selectionMode="single"
            disallowEmptySelection={false}
            selectedKeys={picked ? [picked] : []}
            onSelectionChange={(selected) => {
              const next = [...selected][0];
              setPicked(next === undefined ? null : String(next));
              setMessage(null);
            }}
            items={rows}
            className="max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-[color:var(--color-line)] p-1 outline-none"
          >
            {(l) => {
              const stage = stages.nameOf(l.stage_id) ?? unknownStage();
              const zone = locations.placeFor(l.location_id);
              const here = l.id === linkedId;
              // what tells two leads of one customer apart: where, when, the source and the last activity ("Linked now" is read out in the description)
              const detail = [
                locations.nameOf(l.location_id),
                t('inbox.link.created', 'Created {date}', { date: formatDate(l.created_at, zone) }),
                sourceLabel(l.first_touch.source_category),
                `${t('leads.detail.lastActivity', 'Last activity')} ${formatDateTime(l.last_activity_at, zone)}`,
              ]
                .filter((part): part is string => Boolean(part))
                .join(' · ');
              return (
                <ListBoxItem
                  id={l.id}
                  textValue={`${stage} ${detail}`}
                  isDisabled={here}
                  className="flex min-h-10 cursor-default items-center justify-between gap-3 rounded-[var(--radius-control)] px-2 py-1 text-[length:var(--text-sm)] text-[color:var(--color-ink)] outline-none data-[disabled]:text-[color:var(--color-muted)] data-[hovered]:bg-[var(--color-canvas)] data-[selected]:bg-[color-mix(in_srgb,var(--color-accent)_12%,var(--color-surface))] border-s-[3px] border-s-transparent data-[selected]:border-s-[var(--color-accent)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-2px] data-[focus-visible]:outline-[color:var(--color-focus)]"
                >
                  <span className="flex min-w-0 flex-col">
                    <Text slot="label">{stage}</Text>
                    <Text
                      slot="description"
                      className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]"
                    >
                      {here ? (
                        <span className="sr-only">{t('inbox.link.linked', 'Linked now')}. </span>
                      ) : null}
                      {detail}
                    </Text>
                  </span>
                  {here ? (
                    <Badge variant="secondary" aria-hidden="true" className="shrink-0 whitespace-nowrap">
                      {t('inbox.link.linked', 'Linked now')}
                    </Badge>
                  ) : null}
                </ListBoxItem>
              );
            }}
          </ListBox>
        ) : null}
        {ready && list.data?.more ? (
          <p className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]" data-link-state="more">
            {t('inbox.link.more', 'Not every {lead} of this {person} is listed here.', { lead, person })}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        {waiting || choosable ? (
          <>
            <Button variant="outline" onPress={onClose} isDisabled={pending}>
              {t('form.cancel', 'Cancel')}
            </Button>
            <Button isDisabled={picked === null || pending || !choosable} onPress={() => void submit()}>
              {pending ? <Spinner decorative size="sm" tone="current" /> : null}
              {t('inbox.link.submit', 'Link')}
            </Button>
          </>
        ) : (
          <Button variant="outline" onPress={onClose}>
            {t('form.close', 'Close')}
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  );
}
