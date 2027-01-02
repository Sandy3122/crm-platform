// The log details of one Lead log entry (M15-L5, laid out like an API log in M15-L6): the result with the HTTP status, the
// timestamp, the message as it arrived (pretty JSON scrolling in its own box), where it came from, where each field went,
// the updates timeline with job ids, and the actions. Full screen on a phone, a 44rem side sheet wider up. Names of
// fields always show; values only when the API says `values_shown` (people who may see every customer, while the delivery is
// kept). Send again and Dismiss show only where the API says the entry allows them (`can_send_again`, `can_dismiss`: the
// server folds in `integrations.manage`); a refusal is told in words. Nothing of the entry is kept after the sheet closes.
import { RotateCw, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { FormSheet } from '@/records/form-sheet';
import { textLink } from '@/records/link-style';
import { t } from '@/records/t';
import { QUIET, QueryBody } from '../ads/parts';
import { INCOMING_PATH, SOURCE_PARAM } from '../integrations/incoming-rules';
import { dismiss, sendAgain, useLeadLogDetail, useLeadLogWrite } from './lead-log-data';
import { ResultBadge, SourceCell } from './lead-log-parts';
import {
  type DismissResult,
  type LeadLogDetail,
  prettyPayload,
  type SendAgainResult,
} from './lead-log-rules';
import {
  agoWords,
  customerWords,
  dismissWords,
  hiddenFieldsWords,
  isolate,
  jobWords,
  keptUntilWords,
  maskedWords,
  nextTryWords,
  openLeadWords,
  payloadStateWords,
  placedReasonWords,
  placedWords,
  reasonWords,
  refusalWords,
  sendAgainWords,
  stepOfWords,
  stepTone,
  stepToneWords,
  timelineStepName,
  updatesWords,
  valuesHidden,
  valuesMadeLead,
  when,
} from './lead-log-words';

const ROW =
  'flex flex-col gap-1 border-b border-[var(--color-line)] py-3 first:pt-0 last:border-b-0 last:pb-0';
const H = 'text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]';

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2" data-section={id}>
      <h3 id={id} className={H}>
        {title}
      </h3>
      {children}
    </section>
  );
}

function Fact({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <dt className={QUIET}>{label}</dt>
      <dd className="min-w-0 break-words text-[length:var(--text-sm)] text-[var(--color-ink)]">
        <bdi>{value}</bdi>
      </dd>
    </div>
  );
}

function Actions({ d, onClose }: { d: LeadLogDetail; onClose: () => void }) {
  const { row } = d;
  const [said, setSaid] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const again = useLeadLogWrite<{ result: SendAgainResult }>({
    recordId: row.id,
    send: sendAgain(row.id),
    messageFor: refusalWords,
  });
  const drop = useLeadLogWrite<{ result: DismissResult }>({
    recordId: row.id,
    send: dismiss(row.id),
    messageFor: refusalWords,
  });
  const busy = again.pending || drop.pending;
  const openWebhook = row.source.kind === 'incoming_webhook' && row.source.id;

  return (
    <Section id="lead-log-actions" title={t('leadLog.sheet.actions', 'What you can do')}>
      {row.can_send_again || row.can_dismiss ? null : (
        <p className={QUIET}>{t('leadLog.sheet.noActions', 'Nothing more can be done with this entry.')}</p>
      )}
      <div aria-busy={busy} className="flex flex-wrap items-center gap-2">
        {row.can_send_again ? (
          <Button
            variant="outline"
            className="pointer-coarse:h-11"
            isPending={again.pending}
            isDisabled={busy && !again.pending}
            onPress={() =>
              void again.submit({}).then((done) => {
                if (!done) return;
                setSaid(sendAgainWords(done.result));
                toast(sendAgainWords(done.result));
              })
            }
          >
            <Icon icon={RotateCw} name="RotateCw" className="size-4" />
            {t('leadLog.sheet.again', 'Send again')}
          </Button>
        ) : null}
        {row.can_dismiss ? (
          <Button
            variant="ghost"
            className="pointer-coarse:h-11"
            isDisabled={busy}
            onPress={() => setAsking(true)}
          >
            <Icon icon={Trash2} name="Trash2" className="size-4" />
            {t('leadLog.sheet.dismiss', 'Dismiss')}
          </Button>
        ) : null}
        {openWebhook ? (
          <Link
            to={`${INCOMING_PATH}?${SOURCE_PARAM}=${row.source.id}`}
            onClick={onClose}
            className={`${textLink} inline-flex items-center pointer-coarse:min-h-11`}
          >
            {t('leadLog.sheet.fixMap', 'Fix the map')}
          </Link>
        ) : null}
      </div>
      {again.message ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {again.message}
        </p>
      ) : null}
      {said ? (
        <p role="status" data-action-result className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {said}
        </p>
      ) : null}
      <ConfirmDialog
        open={asking}
        onClose={() => {
          drop.reset();
          setAsking(false);
        }}
        title={t('leadLog.dismiss.title', 'Dismiss this entry?')}
        description={t(
          'leadLog.dismiss.description',
          'It leaves the waiting lists and cannot be sent again. The entry stays in the log as dismissed.',
        )}
        confirmLabel={t('leadLog.dismiss.confirm', 'Dismiss entry')}
        pendingLabel={t('leadLog.dismiss.pending', 'Dismissing…')}
        destructive
        write={drop}
        onConfirm={() =>
          void drop.submit({}).then((done) => {
            if (!done) return;
            setAsking(false);
            setSaid(dismissWords(done.result));
            toast(dismissWords(done.result));
          })
        }
      />
    </Section>
  );
}

const CARD_BOX =
  'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4';
const TONE_BADGE = { good: 'success', bad: 'danger', retry: 'warning', neutral: 'secondary' } as const;

/** What arrived, pretty-printed, scrolling inside its own box (never widening the page). */
function Message({ d }: { d: LeadLogDetail }) {
  const p = d.payload;
  const words = payloadStateWords(d);
  return (
    <Section id="lead-log-message" title={t('leadLog.sheet.message', 'Message')}>
      {p?.state === 'shown' ? (
        <>
          <section
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1)
            tabIndex={0}
            aria-label={t('leadLog.sheet.payload', 'What arrived, as it was received')}
            className="max-h-[28rem] overflow-auto rounded-[var(--radius-panel)] bg-[var(--color-canvas)] outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]"
          >
            <pre
              dir="ltr"
              data-log-payload
              className="whitespace-pre-wrap p-3 text-start font-mono text-[length:var(--text-xs)] leading-relaxed text-[var(--color-ink)] [overflow-wrap:anywhere]"
            >
              {prettyPayload(p.data)}
            </pre>
          </section>
          {p.masked > 0 ? <p className={QUIET}>{maskedWords(p.masked)}</p> : null}
        </>
      ) : (
        <p className={QUIET} data-log-payload-state={p?.state ?? 'none'}>
          {words}
        </p>
      )}
      <p className={QUIET} data-kept>
        {keptUntilWords(d.body_kept_until)}
      </p>
    </Section>
  );
}

/** Each real step in order: the entry, each processing item ("job") and what its last try did. */
function Timeline({ d }: { d: LeadLogDetail }) {
  const steps = d.timeline;
  return (
    <Section id="lead-log-happened" title={t('leadLog.sheet.updates', 'Updates timeline')}>
      <p className={QUIET}>{updatesWords(steps.length)}</p>
      {steps.length > 0 ? (
        <ol aria-label={t('leadLog.sheet.timeline', 'Steps in order')} className="flex flex-col gap-2">
          {steps.map((s, i) => {
            const tone = stepTone(s.step);
            return (
              // the steps come in order and repeat (each try is one): the position is the identity
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered, repeating steps
              <li key={i} className={`${CARD_BOX} flex flex-col gap-1`} data-log-step={s.step}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={QUIET}>{stepOfWords(i + 1, steps.length)}</span>
                  <Badge variant={TONE_BADGE[tone]} className="text-[var(--color-ink)]">
                    {stepToneWords(tone)}
                  </Badge>
                </div>
                <span className="font-medium text-[var(--color-ink)]">{timelineStepName(s.step)}</span>
                <time dateTime={s.at} className={QUIET}>
                  {isolate(when(s.at))}
                </time>
                {s.code ? (
                  <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                    {reasonWords(s.code)}
                  </span>
                ) : null}
                {s.job_id ? (
                  <code
                    dir="ltr"
                    className="break-all text-start font-mono rtl:text-end text-[length:var(--text-xs)] text-[var(--color-muted)]"
                  >
                    {jobWords(s.job_id, s.tries ?? null)}
                  </code>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className={QUIET}>{t('leadLog.sheet.noSteps', 'No steps were recorded for this entry.')}</p>
      )}
      {d.next_try_at ? <p className="text-[length:var(--text-sm)]">{nextTryWords(d.next_try_at)}</p> : null}
    </Section>
  );
}

function Body({ d, onClose }: { d: LeadLogDetail; onClose: () => void }) {
  const { row, attribution: a } = d;
  const customer = customerWords(row.customer_new);
  const utm: [string, string | null][] = [
    [t('leadLog.utm.source', 'Source'), a.utm_source],
    [t('leadLog.utm.medium', 'Medium'), a.utm_medium],
    [t('leadLog.utm.campaign', 'Campaign'), a.utm_campaign],
    [t('leadLog.utm.term', 'Term'), a.utm_term],
    [t('leadLog.utm.content', 'Content'), a.utm_content],
  ];
  // no ad name is kept for a lead (none is asked of Meta): its id is shown where the name would be
  const ads: [string, string | null][] = [
    [t('leadLog.ad.campaign', 'Ad campaign'), a.campaign_name ?? a.campaign_id],
    [t('leadLog.ad.set', 'Ad set'), a.ad_set_name ?? a.ad_set_id],
    [t('leadLog.ad.ad', 'Ad'), a.ad_name ?? a.ad_id],
  ];
  const pages: [string, string | null][] = [
    [t('leadLog.from.landing', 'Landing page'), a.landing_page ?? row.summary?.landing_page ?? null],
    [t('leadLog.from.referrer', 'Came from'), a.referrer ?? null],
    [t('leadLog.from.page', 'Meta Page'), row.summary?.page_name ?? null],
    [t('leadLog.from.form', 'Meta form id'), row.summary?.form_id ?? null],
    [t('leadLog.from.ref', 'Meta entry id'), row.summary?.lead_ref ?? null],
  ];
  const known = [...utm, ...ads, ...pages].some(([, v]) => v) || a.click_ids.length > 0;

  return (
    <div className="flex min-w-0 flex-col gap-6 p-6 pb-10" data-log-detail>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SourceCell source={row.source} />
        <ResultBadge result={row.result} http={row.summary?.http_status ?? null} />
      </div>
      {row.reason ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          {reasonWords(row.reason, row.result)}
        </p>
      ) : null}

      <div className={`${CARD_BOX} flex flex-col gap-1`} data-log-timestamp>
        <span className={QUIET}>{t('leadLog.sheet.timestamp', 'Timestamp')}</span>
        <time dateTime={row.at} className="font-medium text-[var(--color-ink)]">
          {isolate(when(row.at))}
        </time>
        <span className={QUIET}>{agoWords(row.at)}</span>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {customer ? <Badge variant="secondary">{customer}</Badge> : null}
          {row.lead_id ? (
            <Link
              to={recordPath('inquiry', row.lead_id)}
              onClick={onClose}
              className={`${textLink} inline-flex w-fit items-center pointer-coarse:min-h-11`}
            >
              {openLeadWords()}
            </Link>
          ) : null}
        </div>
      </div>

      <Message d={d} />

      <Section id="lead-log-from" title={t('leadLog.sheet.from', 'Where it came from')}>
        {known ? (
          <dl className="flex flex-col gap-1">
            {[...utm, ...ads, ...pages].map(([label, value]) => (
              <Fact key={label} label={label} value={value} />
            ))}
            {a.click_ids.length > 0 ? (
              <Fact label={t('leadLog.from.clickIds', 'Click ids present')} value={a.click_ids.join(', ')} />
            ) : null}
          </dl>
        ) : (
          <p className={QUIET}>{t('leadLog.sheet.noFrom', 'No campaign or ad information came with it.')}</p>
        )}
      </Section>

      <Section id="lead-log-arrived" title={t('leadLog.sheet.went', 'Where each field went')}>
        {d.hidden_fields > 0 ? <p className={QUIET}>{hiddenFieldsWords(d.hidden_fields)}</p> : null}
        {d.fields.length > 0 && !d.values_shown ? (
          <p className={QUIET}>{row.lead_id ? valuesMadeLead() : valuesHidden()}</p>
        ) : null}
        {d.fields.length > 0 ? (
          <ul aria-label={t('leadLog.sheet.fields', 'Fields of this entry')}>
            {d.fields.map((f, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the same name can arrive twice
              <li key={`${f.name}-${i}`} className={ROW}>
                <code
                  dir="ltr"
                  className="break-all text-start font-mono rtl:text-end text-[length:var(--text-sm)]"
                >
                  {f.name}
                </code>
                <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                  {f.reason
                    ? placedReasonWords(placedWords(f.placed_as), reasonWords(f.reason))
                    : placedWords(f.placed_as)}
                </span>
                {d.values_shown && f.value ? (
                  <span className="break-words text-[length:var(--text-sm)]" data-field-value>
                    <bdi>{f.value}</bdi>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className={QUIET}>{t('leadLog.sheet.noFields', 'No fields are kept for this entry.')}</p>
        )}
      </Section>

      <Timeline d={d} />

      <Actions d={d} onClose={onClose} />

      <div className="flex justify-end">
        <Button variant="outline" className="pointer-coarse:h-11" onPress={onClose}>
          {t('leadLog.sheet.close', 'Close')}
        </Button>
      </div>
    </div>
  );
}

function SheetBody({ id, onClose }: { id: string; onClose: () => void }) {
  const query = useLeadLogDetail(id);
  return (
    <QueryBody
      query={query}
      isEmpty={false}
      empty={null}
      loading="card"
      rows={4}
      resource={t('leadLog.thisPage', 'the {lead} log', { lead: entityLabel('inquiry', 'one') })}
    >
      {query.data ? <Body d={query.data} onClose={onClose} /> : null}
    </QueryBody>
  );
}

export function LeadLogSheet({ id, onClose }: { id: string | null; onClose: () => void }) {
  return (
    <FormSheet
      open={id !== null}
      onClose={onClose}
      title={t('leadLog.sheet.title', 'Log details')}
      description={t(
        'leadLog.sheet.description',
        'What arrived, where it came from, where each field went and every step it took.',
      )}
      fields={4}
      wide
    >
      {id ? <SheetBody id={id} onClose={onClose} /> : null}
    </FormSheet>
  );
}
