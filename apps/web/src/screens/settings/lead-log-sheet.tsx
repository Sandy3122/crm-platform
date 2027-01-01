// The side sheet of one Lead log entry (M15-L5): what happened, what arrived, where it came from, and the actions. Names of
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
import type { DismissResult, LeadLogDetail, SendAgainResult } from './lead-log-rules';
import {
  countWords,
  customerWords,
  dismissWords,
  hiddenFieldsWords,
  isolate,
  keptUntilWords,
  nextTryWords,
  openLeadWords,
  placedWords,
  reasonWords,
  refusalWords,
  sendAgainWords,
  stepName,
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
          <Button variant="ghost" isDisabled={busy} onPress={() => setAsking(true)}>
            <Icon icon={Trash2} name="Trash2" className="size-4" />
            {t('leadLog.sheet.dismiss', 'Dismiss')}
          </Button>
        ) : null}
        {openWebhook ? (
          <Link
            to={`${INCOMING_PATH}?${SOURCE_PARAM}=${row.source.id}`}
            onClick={onClose}
            className={textLink}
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
  const known = [...utm, ...ads].some(([, v]) => v) || a.click_ids.length > 0;

  return (
    <div className="flex flex-1 flex-col gap-6 p-6" data-log-detail>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ResultBadge result={row.result} />
          {customer ? <Badge variant="secondary">{customer}</Badge> : null}
          <span className={QUIET}>{isolate(when(row.at))}</span>
        </div>
        <SourceCell source={row.source} />
        {row.reason ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {reasonWords(row.reason, row.result)}
          </p>
        ) : null}
        {row.lead_id ? (
          <Link to={recordPath('inquiry', row.lead_id)} onClick={onClose} className={`${textLink} w-fit`}>
            {openLeadWords()}
          </Link>
        ) : null}
      </div>

      <Section id="lead-log-happened" title={t('leadLog.sheet.happened', 'What happened')}>
        {d.timeline.length > 0 ? (
          <ol aria-label={t('leadLog.sheet.timeline', 'Steps in order')} className="flex flex-col">
            {d.timeline.map((s, i) => (
              // the steps come in order and repeat (each try is one): the position is the identity
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered, repeating steps
              <li key={i} className={ROW}>
                <span className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                  {stepName(s.step)}
                </span>
                <span className={QUIET}>{isolate(when(s.at))}</span>
                {s.code ? (
                  <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                    {reasonWords(s.code)}
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        ) : (
          <p className={QUIET}>{t('leadLog.sheet.noSteps', 'No steps were recorded for this entry.')}</p>
        )}
        {d.next_try_at ? <p className="text-[length:var(--text-sm)]">{nextTryWords(d.next_try_at)}</p> : null}
        <p className={QUIET} data-kept>
          {keptUntilWords(d.body_kept_until)}
        </p>
        {row.kind === 'count' ? <p className={QUIET}>{countWords(row.result, row.count)}</p> : null}
      </Section>

      <Section id="lead-log-arrived" title={t('leadLog.sheet.arrived', 'What arrived')}>
        {d.hidden_fields > 0 ? <p className={QUIET}>{hiddenFieldsWords(d.hidden_fields)}</p> : null}
        {d.fields.length > 0 && !d.values_shown ? (
          <p className={QUIET}>{row.lead_id ? valuesMadeLead() : valuesHidden()}</p>
        ) : null}
        {d.fields.length > 0 ? (
          <ul aria-label={t('leadLog.sheet.fields', 'Fields of this entry')}>
            {d.fields.map((f, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the same name can arrive twice
              <li key={`${f.name}-${i}`} className={ROW}>
                <code dir="ltr" className="break-all font-mono text-[length:var(--text-sm)]">
                  {f.name}
                </code>
                <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
                  {placedWords(f.placed_as)}
                  {f.reason ? ` · ${reasonWords(f.reason)}` : ''}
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

      <Section id="lead-log-from" title={t('leadLog.sheet.from', 'Where it came from')}>
        {known ? (
          <dl className="flex flex-col gap-1">
            {[...utm, ...ads].map(([label, value]) => (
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

      <Actions d={d} onClose={onClose} />

      <div className="flex justify-end">
        <Button variant="outline" onPress={onClose}>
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
      title={t('leadLog.sheet.title', '{lead} log entry', { lead: entityLabel('inquiry', 'one') })}
      description={t(
        'leadLog.sheet.description',
        'What happened to this entry, what arrived and where it came from.',
      )}
      fields={4}
    >
      {id ? <SheetBody id={id} onClose={onClose} /> : null}
    </FormSheet>
  );
}
