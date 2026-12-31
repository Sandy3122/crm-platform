// Leads that did not arrive (M16-07, A4): deliveries of incoming webhooks that did not become a lead (with "Try again" and
// "Dismiss") and, in a second list, the Meta leads and website forms that did not. The two lists together are the count of
// the staff queues on the Reports page. Only ids, codes and times are listed; what a delivery holds is shown in a side
// sheet, field by field, and the values only to a person who may see every contact (`values_shown`). Dismiss works also
// when the kept delivery is deleted already (day 30): that is the only thing left to do with it.
import { Eye, RotateCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { textLink } from '@/records/link-style';
import { num, t } from '@/records/t';
import { targetSummary } from '../settings/lead-forms-target';
import { LeadLogLink } from '../settings/lead-log-link';
import {
  dismissEntry,
  type MetaEntry,
  retryEntry,
  type Source,
  useEntryDetail,
  useMetaEntries,
  useSources,
  useSourceWrite,
  useWebhookEntries,
  type WebhookEntry,
} from './incoming-data';
import { PANEL, QUIET, QueryBody, SectionProblem } from './incoming-parts';
import { daysKept, entryStatus, INCOMING_PATH, isTruncated, ofSource, SOURCE_PARAM } from './incoming-rules';
import {
  actionResultWords,
  automaticWords,
  bodyWords,
  dismissWords,
  entryReasonWords,
  entryStatusWords,
  hiddenFieldsWords,
  isolate,
  keptWords,
  leadWord,
  systemWords,
  typeWords,
  valuesHidden,
  when,
} from './incoming-words';

const ROW =
  'flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-[var(--color-line)] py-3 first:pt-0 last:border-b-0 last:pb-0';

function StatusBadge({ status, reason }: { status: string; reason?: string | null }) {
  const s = entryStatus(status, reason);
  return (
    <Badge
      variant={s === 'needs_action' ? 'warning' : 'secondary'}
      data-entry-status={s}
      className="whitespace-nowrap"
    >
      {entryStatusWords(s)}
    </Badge>
  );
}

function sourceName(sources: readonly Source[] | undefined, id: string | null): string | null {
  if (id === null) return null;
  return sources?.find((s) => s.id === id)?.name ?? null;
}

/* ---- one delivery of an incoming webhook ---- */

function WebhookRow({
  entry,
  name,
  showSource,
  onLook,
}: {
  entry: WebhookEntry;
  name: string | null;
  showSource: boolean;
  onLook: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const retry = useSourceWrite<Record<string, never>, { result: string }>({
    send: retryEntry(entry.inbox_id),
  });
  const dismiss = useSourceWrite<Record<string, never>, { result: string }>({
    send: dismissEntry(entry.inbox_id),
  });
  const gone = entry.kept_until === null;
  const days = daysKept(entry.kept_until, Date.now());
  const label = isolate(when(entry.received_at));

  const tryAgain = async () => {
    const done = await retry.submit({});
    if (done) toast(actionResultWords(done.result));
  };

  return (
    <li data-entry={entry.inbox_id} data-entry-status-of={entry.status} className={ROW}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-[var(--color-ink)]">
            {t('incoming.entry.received', 'Came {when}', { when: label })}
          </span>
          <StatusBadge status={entry.status} reason={entry.reason} />
          {showSource ? (
            <span className={QUIET}>
              {name && entry.lead_source_id ? (
                <Link to={`${INCOMING_PATH}?${SOURCE_PARAM}=${entry.lead_source_id}`} className={textLink}>
                  {t('incoming.entry.via', 'Through {name}', { name: isolate(name) })}
                </Link>
              ) : name ? (
                t('incoming.entry.via', 'Through {name}', { name: isolate(name) })
              ) : (
                t('incoming.entry.viaGone', 'Through a removed incoming webhook')
              )}
            </span>
          ) : null}
        </div>
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {entryReasonWords(entry.reason)}
        </p>
        <p className={QUIET} data-kept>
          {keptWords(entry.kept_until, days)}
        </p>
        {retry.message || dismiss.message ? (
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {retry.message ?? dismiss.message}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('incoming.entry.lookFor', 'See what came {when}', { when: label })}
          onPress={onLook}
        >
          <Icon icon={Eye} name="Eye" className="size-4" />
          {t('incoming.entry.look', 'See')}
        </Button>
        {!gone ? (
          <Button
            variant="outline"
            size="sm"
            isPending={retry.pending}
            aria-label={t('incoming.entry.retryFor', 'Try again: came {when}', { when: label })}
            onPress={() => void tryAgain()}
          >
            <Icon icon={RotateCw} name="RotateCw" className="size-4" />
            {t('incoming.entry.retry', 'Try again')}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('incoming.entry.dismissFor', 'Dismiss: came {when}', { when: label })}
          onPress={() => setAsking(true)}
        >
          <Icon icon={Trash2} name="Trash2" className="size-4" />
          {t('incoming.entry.dismiss', 'Dismiss')}
        </Button>
      </div>
      <ConfirmDialog
        open={asking}
        onClose={() => {
          dismiss.reset();
          setAsking(false);
        }}
        title={t('incoming.dismiss.title', 'Dismiss this delivery?')}
        description={dismissWords(gone)}
        confirmLabel={t('incoming.dismiss.confirm', 'Dismiss delivery')}
        pendingLabel={t('incoming.dismiss.pending', 'Dismissing…')}
        destructive
        write={dismiss}
        fallbackFocus={() => document.querySelector<HTMLElement>('[data-stuck-heading]')}
        onConfirm={() =>
          void dismiss.submit({}).then((done) => {
            if (!done) return;
            setAsking(false);
            toast(actionResultWords(done.result));
          })
        }
      />
    </li>
  );
}

/** What a kept delivery holds, field by field: names always, values only when the API says they may be shown. */
function EntrySheetBody({ id, onClose }: { id: string; onClose: () => void }) {
  const query = useEntryDetail(id);
  const d = query.data;
  return (
    <div className="flex flex-1 flex-col gap-4 p-6" data-entry-detail>
      <QueryBody query={query} isEmpty={false} empty={null} loading="card" rows={3}>
        {d ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={d.status} reason={d.reason} />
              <span className={QUIET}>
                {t('incoming.entry.received', 'Came {when}', { when: isolate(when(d.received_at)) })}
              </span>
            </div>
            <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
              {entryReasonWords(d.reason)}
            </p>
            <p className={QUIET}>{keptWords(d.kept_until, daysKept(d.kept_until, Date.now()))}</p>
            {d.body !== 'kept' ? <p className={QUIET}>{bodyWords(d.body)}</p> : null}
            {d.hidden_fields > 0 ? <p className={QUIET}>{hiddenFieldsWords(d.hidden_fields)}</p> : null}
            {d.body === 'kept' && !d.values_shown ? <p className={QUIET}>{valuesHidden()}</p> : null}
            {d.fields.length > 0 ? (
              <ul aria-label={t('incoming.entry.fields', 'Fields of this delivery')}>
                {d.fields.map((f) => (
                  <li key={f.path} className={ROW}>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <code dir="ltr" className="break-all font-mono text-[length:var(--text-sm)]">
                          {f.path}
                        </code>
                        <Badge variant="secondary">{typeWords(f.type)}</Badge>
                      </div>
                      {f.values && f.values.length > 0 ? (
                        <p className="break-words text-[length:var(--text-sm)]">
                          <bdi>{f.values.slice(0, 3).join(', ')}</bdi>
                        </p>
                      ) : null}
                      {f.mapping ? (
                        <p className="text-[length:var(--text-sm)]">
                          {targetSummary(f.mapping, {
                            locationName: () => undefined,
                            fieldLabel: () => undefined,
                          })}
                        </p>
                      ) : f.automatic ? (
                        <p className={QUIET}>{automaticWords(f.automatic)}</p>
                      ) : (
                        <p className={QUIET}>
                          {t('incoming.map.none', 'Not matched yet. Its value is kept but not placed.')}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
            {d.lead_source_id ? (
              <p className={QUIET}>
                {t(
                  'incoming.entry.repair',
                  'To change how it is read, match the fields on the page of its incoming webhook, then try again.',
                )}{' '}
                <Link
                  to={`${INCOMING_PATH}?${SOURCE_PARAM}=${d.lead_source_id}`}
                  onClick={onClose}
                  className={textLink}
                >
                  {t('incoming.entry.open', 'Open the incoming webhook')}
                </Link>
              </p>
            ) : null}
          </>
        ) : null}
      </QueryBody>
      <div className="flex justify-end">
        <Button variant="outline" onPress={onClose}>
          {t('incoming.entry.close', 'Close')}
        </Button>
      </div>
    </div>
  );
}

/* ---- the Meta and website list: read only ---- */

function MetaRow({ entry }: { entry: MetaEntry }) {
  return (
    <li data-entry={entry.inbox_id} className={ROW}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-[var(--color-ink)]">{systemWords(entry.system)}</span>
          <StatusBadge status={entry.status} reason={entry.reason} />
          <span className={QUIET}>
            {t('incoming.entry.received', 'Came {when}', { when: isolate(when(entry.received_at)) })}
          </span>
        </div>
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {entryReasonWords(entry.reason, entry.system)}
        </p>
      </div>
    </li>
  );
}

function Count({ n }: { n: number }) {
  return (
    <Badge variant="secondary" className="ms-2">
      {num(n)}
    </Badge>
  );
}

/**
 * The deliveries that did not become a lead. `sourceId` set: only those of one incoming webhook (its own page). Unset: all
 * of them, and the second list with the Meta leads and website forms.
 */
export function StuckLeads({ sourceId }: { sourceId: string | null }) {
  const webhook = useWebhookEntries();
  const meta = useMetaEntries();
  const sources = useSources();
  const [looking, setLooking] = useState<string | null>(null);
  const rows = webhook.data ? ofSource(webhook.data.data, sourceId) : [];
  const more = isTruncated(webhook.data);
  // on one webhook's page the heading is the page's own; this one only names the list for a screen reader
  const Heading = sourceId === null ? 'h2' : 'h3';

  return (
    <div className="flex flex-col gap-4">
      <section
        aria-labelledby="stuck-webhook-h"
        className={`${PANEL} flex flex-col gap-3`}
        data-section="stuck-webhook"
      >
        <Heading
          id="stuck-webhook-h"
          data-stuck-heading
          tabIndex={-1}
          className={`text-[length:var(--text-base)] font-semibold text-[var(--color-ink)] outline-none ${sourceId === null ? '' : 'sr-only'}`}
        >
          {t('incoming.stuck.webhook.title', 'From incoming webhooks')}
          {webhook.data && sourceId === null ? <Count n={webhook.data.total} /> : null}
        </Heading>
        <p className={QUIET}>
          <LeadLogLink
            filter={{ sourceKind: 'incoming_webhook', ...(sourceId !== null ? { sourceId } : {}) }}
          />
        </p>
        <QueryBody
          query={webhook}
          isEmpty={rows.length === 0}
          empty={
            <p className={QUIET} data-state={more ? 'stuck-unknown' : 'stuck-empty'}>
              {more
                ? t(
                    'incoming.stuck.unknown',
                    'The list reads only the first {shown} of {total} deliveries of all incoming webhooks, so some of this one may not be shown here. Use Try all again to try them all.',
                    { shown: webhook.data?.data.length ?? 0, total: webhook.data?.total ?? 0 },
                  )
                : t(
                    'incoming.stuck.webhook.empty',
                    'No delivery is waiting for you. Every one became a {lead} or was dismissed.',
                    { lead: leadWord() },
                  )}
            </p>
          }
        >
          <ul aria-labelledby="stuck-webhook-h">
            {rows.map((e) => (
              <WebhookRow
                key={e.inbox_id}
                entry={e}
                name={sourceName(sources.data, e.lead_source_id)}
                showSource={sourceId === null}
                onLook={() => setLooking(e.inbox_id)}
              />
            ))}
          </ul>
          {more ? (
            <p className={QUIET}>
              {t(
                'incoming.stuck.more',
                'The list shows the first {shown} of {total}. Work through these to see the rest.',
                {
                  shown: webhook.data?.data.length ?? 0,
                  total: webhook.data?.total ?? 0,
                },
              )}
            </p>
          ) : null}
        </QueryBody>
      </section>
      {sourceId === null ? (
        <section
          aria-labelledby="stuck-meta-h"
          className={`${PANEL} flex flex-col gap-3`}
          data-section="stuck-meta"
        >
          <h2
            id="stuck-meta-h"
            className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]"
          >
            {t('incoming.stuck.meta.title', 'From Facebook Pages and website forms')}
            {meta.data ? <Count n={meta.data.total} /> : null}
          </h2>
          {meta.status === 'error' ? (
            <SectionProblem error={meta.error} onRetry={() => void meta.refetch()} />
          ) : (
            <QueryBody
              query={meta}
              isEmpty={(meta.data?.data.length ?? 0) === 0}
              empty={
                <EmptyPlace
                  icon={Eye}
                  iconName="Eye"
                  title={t('incoming.stuck.meta.empty.title', 'Nothing is stuck here')}
                  description={t(
                    'incoming.stuck.meta.empty.description',
                    'Every {lead} from your Facebook Pages and website forms was added.',
                    { lead: leadWord() },
                  )}
                />
              }
            >
              <ul aria-labelledby="stuck-meta-h">
                {meta.data?.data.map((e) => (
                  <MetaRow key={e.inbox_id} entry={e} />
                ))}
              </ul>
              <p className={QUIET}>
                {t('incoming.stuck.meta.help', 'These are handled where their forms are set up.')}{' '}
                <Link to="/integrations/lead-forms" className={textLink}>
                  {t('incoming.stuck.meta.link', 'Open the form settings')}
                </Link>
              </p>
            </QueryBody>
          )}
        </section>
      ) : null}
      <FormSheet
        open={looking !== null}
        onClose={() => setLooking(null)}
        title={t('incoming.entry.sheet.title', 'What came')}
        description={t(
          'incoming.entry.sheet.description',
          'The fields of this delivery as they are read now, through the current matching.',
        )}
        fields={3}
      >
        {looking ? <EntrySheetBody id={looking} onClose={() => setLooking(null)} /> : null}
      </FormSheet>
    </div>
  );
}
