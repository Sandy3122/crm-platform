// "Link to a lead" (M16-06c): a dialog over the thread, a lazy chunk. It lists the open leads of the thread's customer and
// links one with PATCH /v1/conversations/{id} `{inquiry_id}` (If-Match, Idempotency-Key). The link copies the conversation's
// ad data and website visit into the lead's EMPTY places only; nothing the lead has is overwritten and its first source never
// changes (the server does this, PADR-101 amendment 7). Only people who may change leads fill them: for others the link alone
// is made, and the words say so. Ids only in keys and addresses: no name, number or message text.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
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
import { formatDate } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { createKeyKeeper, isUnknownOutcome } from '@/records/write-rules';
import { sourceLabel } from '../lead/shared';
import { type ThreadRead, threadKey } from './data';
import { isStale, linkRefusalWords, staleWords } from './words';

const PAGE = 50;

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
  const customer = lower(entityLabel('contact', 'one'));

  // read when the dialog opens and never kept: the key holds ids only, and the list is not shown again from memory
  const list = useQuery({
    queryKey: ['conversations', 'link-leads', contactId],
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/contacts/{id}/inquiries', {
            params: { path: { id: contactId }, query: { limit: PAGE } },
          }),
        )
      ).data.filter((l) => l.outcome === 'open'),
  });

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
      } else setMessage(linkRefusalWords(error));
    } catch (error) {
      keys.current.settle('unknown');
      setMessage(linkRefusalWords(error));
    } finally {
      lock.current = false;
      setPending(false);
    }
  };

  const rows = list.data ?? [];
  const waiting = list.isPending || (list.isSuccess && stages.isLoading);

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
            'The {lead} gets the ad and campaign details of this conversation where it has none. Nothing it already has is overwritten, and its first source stays as it is. If you may not change {leads}, the link is made and nothing is copied.',
            { lead, leads },
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-6 pt-4">
        <FormErrorSummary message={message} />
        {waiting ? (
          <div aria-hidden="true" className="flex flex-col gap-2" data-link-state="loading">
            {['a', 'b', 'c'].map((k) => (
              <Skeleton key={k} className="h-10 w-full" />
            ))}
          </div>
        ) : null}
        {list.isError ? <RecordProblem error={list.error} onRetry={() => void list.refetch()} /> : null}
        {list.isSuccess && !waiting && rows.length === 0 ? (
          <p
            role="status"
            className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]"
            data-link-state="empty"
          >
            {t('inbox.link.empty', 'This {customer} has no open {leads} to link.', { customer, leads })}
          </p>
        ) : null}
        {rows.length > 0 && !waiting ? (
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
              const detail = [
                t('inbox.link.created', 'Created {date}', {
                  date: formatDate(l.created_at, locations.placeFor(l.location_id)),
                }),
                sourceLabel(l.first_touch.source_category),
              ].join(' · ');
              return (
                <ListBoxItem
                  id={l.id}
                  textValue={`${stage} ${detail}`}
                  isDisabled={l.id === linkedId}
                  className="flex min-h-10 cursor-default items-center justify-between gap-3 rounded-[var(--radius-control)] px-2 py-1 text-[length:var(--text-sm)] text-[color:var(--color-ink)] outline-none data-[disabled]:text-[color:var(--color-muted)] data-[hovered]:bg-[var(--color-canvas)] data-[selected]:bg-[color-mix(in_srgb,var(--color-accent)_12%,var(--color-surface))] border-s-[3px] border-s-transparent data-[selected]:border-s-[var(--color-accent)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-2px] data-[focus-visible]:outline-[color:var(--color-focus)]"
                >
                  <span className="flex min-w-0 flex-col">
                    <Text slot="label">{stage}</Text>
                    <Text
                      slot="description"
                      className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]"
                    >
                      {detail}
                    </Text>
                  </span>
                  {l.id === linkedId ? (
                    <Badge variant="secondary">{t('inbox.link.linked', 'Linked now')}</Badge>
                  ) : null}
                </ListBoxItem>
              );
            }}
          </ListBox>
        ) : null}
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose} isDisabled={pending}>
          {t('form.cancel', 'Cancel')}
        </Button>
        <Button isDisabled={picked === null || pending} onPress={() => void submit()}>
          {pending ? <Spinner decorative size="sm" tone="current" /> : null}
          {t('inbox.link.submit', 'Link')}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
