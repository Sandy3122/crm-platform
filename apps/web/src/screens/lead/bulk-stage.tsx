// "Change stage" for the Leads selected in the list (UI1-10, first slice). API: POST /v1/inquiries/bulk/preview (counts,
// stores nothing), POST /v1/inquiries/bulk (starts a background job, 202 {id}), GET /v1/inquiries/bulk-jobs/{id} and
// .../items. At most 200 Leads per job and no "all matching" step yet. Always two steps: PREVIEW (how many would change
// and why the others would not), then APPLY. The job runs in the background; this sheet follows it until it ends and
// lists the Leads that were not changed, each with its reason in words. A Lead the person may not change, or cannot
// see, is reported and left alone (never an error for the whole job). Needs `inquiries.bulk` and, for each Lead,
// permission to manage it in its Location; a refusal is said in words.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Layers } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { NONE, SelectField } from '@/records/form-fields';
import { FormSheet } from '@/records/form-sheet';
import { useCursorList } from '@/records/hooks';
import { LoadMoreFooter } from '@/records/load-more-table';
import { useLostReasons, useStages } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { useWrite } from '@/records/write';

type Preview = components['schemas']['InquiryBulkPreview'];
type Item = components['schemas']['InquiryBulkItem'];
type Body = components['schemas']['InquiryBulkRequest'];

/** The most Leads one bulk change may hold (the API's cap). */
export const BULK_MAX = 200;

const outcomeWords = (outcome: Item['outcome']): string => {
  switch (outcome) {
    case 'changed':
      return t('leads.bulk.outcome.changed', 'Changed');
    case 'skipped_already':
      return t('leads.bulk.outcome.skipped', 'Already in this stage');
    case 'not_found':
      return t('leads.bulk.outcome.notFound', 'Not found, or you cannot see it');
    case 'not_permitted':
      return t('leads.bulk.outcome.notPermitted', 'You cannot change it in its Location');
    case 'invalid':
      return t('leads.bulk.outcome.invalid', 'Could not be moved to this stage');
    case 'failed':
      return t('leads.bulk.outcome.failed', 'Failed; try again');
  }
};

export function BulkStageButton({ ids, onFinished }: { ids: string[]; onFinished: () => void }) {
  const [open, setOpen] = useState(false);
  // the selection is cleared when the sheet is CLOSED after a job ended, never while the result is on screen
  const [finished, setFinished] = useState(false);
  const tooMany = ids.length > BULK_MAX;
  const leads = lower(entityLabel('inquiry', 'many'));
  const close = () => {
    setOpen(false);
    if (finished) {
      setFinished(false);
      onFinished();
    }
  };
  return (
    <>
      <Button variant="outline" size="sm" isDisabled={tooMany} onPress={() => setOpen(true)}>
        <Icon icon={Layers} name="Layers" className="size-4" />
        {t('leads.bulk.button', 'Change stage')}
      </Button>
      {tooMany ? (
        <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('leads.bulk.tooMany', 'Select at most {max} {leads} at a time.', { max: num(BULK_MAX), leads })}
        </span>
      ) : null}
      <FormSheet
        open={open}
        onClose={close}
        title={t('leads.bulk.title', 'Change stage of {count} {leads}', { count: num(ids.length), leads })}
        description={t(
          'leads.bulk.description',
          'You will see how many would change before anything does. The change runs in the background.',
        )}
      >
        <Flow ids={ids} onClose={close} onFinished={() => setFinished(true)} />
      </FormSheet>
    </>
  );
}

function Flow({ ids, onClose, onFinished }: { ids: string[]; onClose: () => void; onFinished: () => void }) {
  const stages = useStages();
  const [stageId, setStageId] = useState(NONE);
  const [reasonId, setReasonId] = useState(NONE);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const category = stageId === NONE ? undefined : stages.categoryOf(stageId);
  const lost = category === 'lost';
  const reasons = useLostReasons(lost);
  const open = stages.stages.filter((s) => !(s as { retired_at?: string | null }).retired_at);
  const body = (): Body => ({
    action: 'change_stage',
    ids,
    stage_id: stageId,
    ...(lost && reasonId !== NONE ? { lost_reason_id: reasonId } : {}),
  });
  const previewWrite = useWrite<Body, Preview>({
    resource: 'inquiry-bulk-preview',
    precondition: 'none',
    place: () => null,
    send: (b) => api().POST('/v1/inquiries/bulk/preview', { body: b }),
  });
  const applyWrite = useWrite<Body, { id: string }>({
    resource: 'inquiry-bulk',
    precondition: 'none',
    place: () => null,
    send: (b, h) =>
      api().POST('/v1/inquiries/bulk', {
        params: { header: { 'Idempotency-Key': h.idempotencyKey } },
        body: b,
      }),
  });
  const ready = stageId !== NONE && (!lost || reasonId !== NONE);
  const choose = (next: () => void) => {
    setPreview(null);
    previewWrite.reset();
    applyWrite.reset();
    next();
  };
  if (jobId) return <Job id={jobId} onClose={onClose} onFinished={onFinished} />;
  return (
    <div className="flex flex-col gap-4">
      <SelectField
        name="stage_id"
        label={t('leads.bulk.stage', 'New stage')}
        value={stageId}
        placeholder={t('leads.bulk.stage.pick', 'Choose a stage')}
        options={open.map((s) => ({ id: s.id, label: s.label }))}
        onChange={(v) =>
          choose(() => {
            setStageId(v);
            setReasonId(NONE);
          })
        }
      />
      {lost ? (
        <SelectField
          name="lost_reason_id"
          label={t('leads.bulk.reason', 'Reason it was lost')}
          description={t('leads.bulk.reason.help', 'The same reason is used for every selected {lead}.', {
            lead: lower(entityLabel('inquiry', 'one')),
          })}
          value={reasonId}
          placeholder={t('leads.bulk.reason.pick', 'Choose a reason')}
          options={reasons.reasons.map((r) => ({ id: r.id, label: r.label }))}
          onChange={(v) => choose(() => setReasonId(v))}
        />
      ) : null}
      <div>
        <Button
          variant="outline"
          isDisabled={!ready}
          isPending={previewWrite.pending}
          onPress={() =>
            void previewWrite.submit(body()).then((p) => {
              if (p) setPreview(p);
            })
          }
        >
          {previewWrite.pending
            ? t('leads.bulk.previewing', 'Checking…')
            : t('leads.bulk.preview', 'Preview')}
        </Button>
      </div>
      {previewWrite.message ? <Problem text={previewWrite.message} /> : null}
      {preview ? (
        <section
          aria-label={t('leads.bulk.preview.title', 'Preview')}
          className="flex flex-col gap-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
        >
          <p className="text-[length:var(--text-base)] font-medium text-[var(--color-ink)]">
            {t('leads.bulk.preview.change', '{count} would change.', { count: num(preview.would_change) })}
          </p>
          {preview.would_skip > 0 ? (
            <>
              <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                {t('leads.bulk.preview.skip', '{count} would be left as they are:', {
                  count: num(preview.would_skip),
                })}
              </p>
              <ul className="list-disc ps-5 text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {(['skipped_already', 'not_found', 'not_permitted', 'invalid'] as const)
                  .filter((k) => preview.reasons[k] > 0)
                  .map((k) => (
                    <li key={k}>
                      {num(preview.reasons[k])} · {outcomeWords(k)}
                    </li>
                  ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : null}
      {applyWrite.message ? <Problem text={applyWrite.message} /> : null}
      <div className="flex justify-end gap-2">
        <Button variant="outline" onPress={onClose}>
          {t('form.cancel', 'Cancel')}
        </Button>
        <Button
          isDisabled={!preview || preview.would_change === 0}
          isPending={applyWrite.pending}
          onPress={() =>
            void applyWrite.submit(body()).then((started) => {
              if (started) setJobId(started.id);
            })
          }
        >
          {applyWrite.pending
            ? t('leads.bulk.applying', 'Starting…')
            : t('leads.bulk.apply', 'Change {count}', { count: num(preview?.would_change ?? 0) })}
        </Button>
      </div>
    </div>
  );
}

function Problem({ text }: { text: string }) {
  return (
    <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
      {text}
    </p>
  );
}

/** Follows the job every 2 seconds while it runs, then lists what was not changed. */
function Job({ id, onClose, onFinished }: { id: string; onClose: () => void; onFinished: () => void }) {
  const queryClient = useQueryClient();
  const announced = useRef(false);
  const query = useQuery({
    queryKey: ['inquiry-bulk-job', id],
    retry: false,
    queryFn: async () =>
      unwrap(await api().GET('/v1/inquiries/bulk-jobs/{id}', { params: { path: { id } } })),
    refetchInterval: (q) => (q.state.data?.state === 'running' ? 2000 : false),
  });
  const job = query.data;
  const ended = job !== undefined && job.state !== 'running';
  const done = job?.state === 'done';
  // once, when the job ends: the lists are read again and the person is told
  useEffect(() => {
    if (!ended || announced.current) return;
    announced.current = true;
    void queryClient.invalidateQueries({ queryKey: ['inquiries'] });
    onFinished();
    if (done) toast(t('leads.bulk.done.toast', 'Stages changed'));
  }, [ended, done, queryClient, onFinished]);
  if (query.status === 'error') {
    return (
      <Problem
        text={t(
          'leads.bulk.progress.failed',
          'We could not read the progress. The change itself keeps running.',
        )}
      />
    );
  }
  if (!job) return <Spinner aria-label={t('leads.bulk.progress.loading', 'Reading progress')} />;
  return (
    <div className="flex flex-col gap-4">
      <p
        role="status"
        aria-live="polite"
        className="flex items-center gap-2 text-[length:var(--text-base)] text-[var(--color-ink)]"
      >
        {job.state === 'running' ? <Spinner size="sm" decorative /> : null}
        {job.state === 'running'
          ? t('leads.bulk.running', 'Working: {done} of {planned} done.', {
              done: num(job.changed + job.skipped + job.failed),
              planned: num(job.planned),
            })
          : job.state === 'done'
            ? t(
                'leads.bulk.finished',
                'Done: {changed} changed, {skipped} left as they were, {failed} failed.',
                {
                  changed: num(job.changed),
                  skipped: num(job.skipped),
                  failed: num(job.failed),
                },
              )
            : job.state === 'cancelled'
              ? t(
                  'leads.bulk.cancelled',
                  'Stopped: your access changed while it ran. {changed} were changed first.',
                  {
                    changed: num(job.changed),
                  },
                )
              : t('leads.bulk.stopped', 'The change stopped with an error. {changed} were changed first.', {
                  changed: num(job.changed),
                })}
      </p>
      {ended ? <NotChanged id={id} /> : null}
      <div className="flex justify-end">
        <Button onPress={onClose}>{t('leads.bulk.close', 'Close')}</Button>
      </div>
    </div>
  );
}

function NotChanged({ id }: { id: string }) {
  const list = useCursorList({
    key: ['inquiry-bulk-job', id, 'items'],
    fetcher: (cursor) =>
      api().GET('/v1/inquiries/bulk-jobs/{id}/items', {
        params: { path: { id }, query: cursor ? { cursor } : {} },
      }),
  });
  const rows = list.rows.filter((r) => r.outcome !== 'changed');
  if (list.status === 'error') {
    return <Problem text={t('leads.bulk.items.failed', 'We could not read the list of results.')} />;
  }
  if (rows.length === 0 && !list.hasNextPage) return null;
  return (
    <section aria-label={t('leads.bulk.items.title', 'Not changed')}>
      <h3 className="mb-2 text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {t('leads.bulk.items.title', 'Not changed')}
      </h3>
      <ul className="flex flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-panel)] border border-[var(--color-line)]">
        {rows.map((r) => (
          <li
            key={r.inquiry_id}
            className="flex items-center justify-between gap-3 px-3 py-2 text-[length:var(--text-sm)]"
          >
            <span className="text-[var(--color-ink)]">{outcomeWords(r.outcome)}</span>
            {r.outcome === 'not_found' ? null : (
              <Link
                to={recordPath('inquiry', r.inquiry_id)}
                className="text-[var(--color-accent)] underline-offset-4 hover:underline"
              >
                {t('leads.bulk.items.open', 'Open {lead}', { lead: lower(entityLabel('inquiry', 'one')) })}
              </Link>
            )}
          </li>
        ))}
      </ul>
      <LoadMoreFooter list={list} showCount={false} />
    </section>
  );
}
