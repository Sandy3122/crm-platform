// Settings > Lead settings > Inactivity rule (UI1-04). API: GET /v1/inquiry-settings/inactivity, POST .../preview,
// POST .../inactivity (apply), GET .../changes/{id}. An open Lead with no activity for N days is closed as lost into the
// stage marked "Inactivity close". Changing N is a two-step action: PREVIEW first (how many open Leads would close
// now; the API keeps those ids for 24 hours), then APPLY "from now on only" (nothing closes at once) or "also close
// those now" (done in the background; the page follows its progress). Never one step: the person sees the count
// before anything closes. Needs `inquiry_settings.manage`; a refusal shows the not-permitted state.
import { useQuery } from '@tanstack/react-query';
import { Hourglass } from 'lucide-react';
import { useState } from 'react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { FormErrorsProvider, FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { entityLabel } from '@/nav/labels';
import { RecordList } from '@/records/record-states';
import { lower, num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import { SettingsPage } from './frame';

type Setting = components['schemas']['InquiryInactivitySetting'];
type Preview = components['schemas']['InquiryInactivityPreview'];
type Mode = 'forward' | 'backlog';
type Written = { id: string; version: number };

const RESOURCE = 'inquiry-settings';

/** Whole days inside the tenant's range, or null. Typed text is never trusted: the API checks again. */
export function parseDays(text: string, min: number, max: number): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,4}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= min && n <= max ? n : null;
}

export function Component() {
  const query = useQuery({
    queryKey: [RESOURCE, 'inactivity'],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/inquiry-settings/inactivity')),
  });
  const lead = lower(entityLabel('inquiry', 'one'));
  return (
    <SettingsPage
      title={t('settings.inactivity.title', 'Inactivity rule')}
      description={t(
        'settings.inactivity.description',
        'Close an open {lead} as lost when nobody has worked on it for a number of days.',
        { lead },
      )}
    >
      <RecordList query={query} isEmpty={false} empty={null} padded={false}>
        {query.data ? <Rule setting={query.data} lead={lead} /> : null}
      </RecordList>
    </SettingsPage>
  );
}

function Rule({ setting, lead }: { setting: Setting; lead: string }) {
  const [text, setText] = useState(String(setting.days));
  const [preview, setPreview] = useState<{ days: number; data: Preview } | null>(null);
  const [mode, setMode] = useState<Mode>('forward');
  const [change, setChange] = useState<string | null>(null);
  const [applied, setApplied] = useState<{ days: number; mode: Mode } | null>(null);
  const days = parseDays(text, setting.min, setting.max);

  const previewWrite = useWrite<{ days: number }, Preview>({
    resource: RESOURCE,
    precondition: 'none',
    place: (field) => (field === 'days' ? 'days' : null),
    send: (body, h) =>
      api().POST('/v1/inquiry-settings/inactivity/preview', {
        params: { header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });
  const applyWrite = useWrite<{ preview_id: string; mode: Mode }, Written>({
    resource: RESOURCE,
    precondition: 'none',
    place: () => null,
    send: (body, h) =>
      api().POST('/v1/inquiry-settings/inactivity', {
        params: { header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });

  const runPreview = async () => {
    if (days === null) {
      previewWrite.errors.applyProblem(
        {
          errors: {
            days: [
              t('settings.inactivity.days.range', 'Enter a whole number from {min} to {max}.', {
                min: num(setting.min),
                max: num(setting.max),
              }),
            ],
          },
        },
        400,
      );
      return;
    }
    setApplied(null);
    setChange(null);
    const data = await previewWrite.submit({ days });
    setPreview(data ? { days, data } : null);
  };

  const apply = async () => {
    if (!preview) return;
    const done = await applyWrite.submit({ preview_id: preview.data.preview_id, mode });
    if (!done) return;
    setApplied({ days: preview.days, mode });
    setPreview(null);
    if (mode === 'backlog') setChange(done.id);
  };

  // a changed number makes the preview out of date: it must be asked for again
  const previewIsCurrent = preview !== null && preview.days === days;

  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <section
        aria-label={t('settings.inactivity.current', 'Current rule')}
        className="flex flex-col gap-1 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
      >
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('settings.inactivity.current', 'Current rule')}
        </p>
        <p className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
          {t('settings.inactivity.current.value', 'Close after {days} days without activity', {
            days: num(setting.days),
          })}
        </p>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'settings.inactivity.range',
            'Your range is {min} to {max} days. A closed {lead} is marked lost and moved to the stage marked "Inactivity close".',
            { min: num(setting.min), max: num(setting.max), lead },
          )}
        </p>
      </section>

      <FormErrorsProvider errors={previewWrite.errors}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void runPreview();
          }}
        >
          <FormField
            name="days"
            label={t('settings.inactivity.days', 'Days without activity')}
            description={t(
              'settings.inactivity.days.help',
              'Between {min} and {max}. You will see how many open {lead}s this closes before anything changes.',
              { min: num(setting.min), max: num(setting.max), lead },
            )}
            value={text}
            onChange={setText}
            isRequired
            validationBehavior="aria"
          >
            <Input inputMode="numeric" className="w-32" />
          </FormField>
          {previewWrite.message ? (
            <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
              {previewWrite.message}
            </p>
          ) : null}
          <div>
            <Button type="submit" variant="outline" isPending={previewWrite.pending}>
              {previewWrite.pending ? (
                t('settings.inactivity.previewing', 'Checking…')
              ) : (
                <>
                  <Hourglass aria-hidden className="size-4" />
                  {t('settings.inactivity.preview', 'Preview what this closes')}
                </>
              )}
            </Button>
          </div>
        </form>
      </FormErrorsProvider>

      {previewIsCurrent && preview ? (
        <section
          aria-label={t('settings.inactivity.preview.title', 'Preview')}
          className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
        >
          <p className="text-[length:var(--text-base)] text-[var(--color-ink)]">
            {preview.data.would_close === 0
              ? t('settings.inactivity.preview.none', 'No open {lead}s would close now.', { lead })
              : t('settings.inactivity.preview.count', '{count} open {lead}s would close now.', {
                  count: num(preview.data.would_close),
                  lead,
                })}
          </p>
          <RadioGroup
            aria-label={t('settings.inactivity.mode', 'When it takes effect')}
            value={mode}
            onChange={(value) => setMode(value === 'backlog' ? 'backlog' : 'forward')}
          >
            <Radio value="forward">
              {t('settings.inactivity.mode.forward', 'From now on only. Nothing closes today.')}
            </Radio>
            <Radio value="backlog">
              {t(
                'settings.inactivity.mode.backlog',
                'Also close the {lead}s counted above, in the background.',
                {
                  lead,
                },
              )}
            </Radio>
          </RadioGroup>
          {applyWrite.message ? (
            <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
              {applyWrite.message}
            </p>
          ) : null}
          <div>
            <Button isPending={applyWrite.pending} onPress={() => void apply()}>
              {applyWrite.pending
                ? t('settings.inactivity.applying', 'Applying…')
                : t('settings.inactivity.apply', 'Apply')}
            </Button>
          </div>
        </section>
      ) : null}

      {applied ? (
        <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {applied.mode === 'backlog'
            ? t(
                'settings.inactivity.applied.backlog',
                'Saved: {days} days. Closing the waiting {lead}s now.',
                {
                  days: num(applied.days),
                  lead,
                },
              )
            : t('settings.inactivity.applied.forward', 'Saved: {days} days, from now on.', {
                days: num(applied.days),
              })}
        </p>
      ) : null}
      {change ? <ChangeProgress id={change} lead={lead} /> : null}
    </div>
  );
}

/** Follows a backlog close until it ends. Polls every 3 seconds while it runs, and stops when it is done. */
function ChangeProgress({ id, lead }: { id: string; lead: string }) {
  const query = useQuery({
    queryKey: [RESOURCE, 'inactivity-change', id],
    retry: false,
    queryFn: async () =>
      unwrap(
        await api().GET('/v1/inquiry-settings/inactivity/changes/{id}', {
          params: { path: { id } },
        }),
      ),
    refetchInterval: (q) => (q.state.data?.state === 'running' ? 3000 : false),
  });
  const change = query.data;
  if (query.status === 'error') {
    return (
      <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
        {t(
          'settings.inactivity.progress.failed',
          'We could not read the progress. The change itself is saved.',
        )}
      </p>
    );
  }
  if (!change)
    return <Spinner size="sm" aria-label={t('settings.inactivity.progress.loading', 'Reading progress')} />;
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]"
    >
      {change.state === 'running' ? <Spinner size="sm" decorative /> : null}
      <span>
        {change.state === 'running'
          ? t('settings.inactivity.progress.running', 'Closing {lead}s: {closed} of {planned} done.', {
              lead,
              closed: num(change.closed),
              planned: num(change.planned),
            })
          : change.state === 'done'
            ? t(
                'settings.inactivity.progress.done',
                'Done: {closed} {lead}s closed, {skipped} skipped because they changed meanwhile.',
                { lead, closed: num(change.closed), skipped: num(change.skipped) },
              )
            : t(
                'settings.inactivity.progress.stopped',
                'The background close stopped. {closed} of {planned} were closed.',
                {
                  closed: num(change.closed),
                  planned: num(change.planned),
                },
              )}
      </span>
    </div>
  );
}
