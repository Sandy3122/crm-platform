// Ads > Log (M16-12b). API: GET /v1/ad-results (`ad_results.view`) and POST /v1/ad-results/{id}/send-again (`ad_results.manage`).
// Every result this business sent to an ad platform, or decided not to, newest first, 50 at a time. A row shows the time, the
// platform, the event and the name sent, the state in words with an icon, and why. It never shows a name, phone, e-mail, click id,
// platform lead id, event id or request id (the API does not send them). The {lead} link is there only when the person may see
// that {lead}, which the row says as "Not shown" when it is hidden; the value only with the right to see revenue: it comes as null
// otherwise and the row then shows "—" (one line under the table says who sees values), so counts never depend on who looks.
//
// "Send again" is offered where the API says `can_send_again`. Each refusal of the API is told in words (a platform that is
// switched off, a result that is too old, no working connection). After it works the row is waiting again and focus stays on the row.
//
// Designed states: loading, empty (with and without a filter), error with Try again, refused (403), data as of with a Read again
// button, load more with its own error, saving. Filters are codes only, never typed text, and are never in the address.
import { ListX, RefreshCw, RotateCcw } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { DataAsOf } from '@/components/patterns/dashboard-section';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { deletedName } from '@/records/delete-words';
import { EmptyPlace } from '@/records/display';
import { NONE, SelectField } from '@/records/form-fields';
import { textLink } from '@/records/link-style';
import { LoadMoreFooter } from '@/records/load-more-table';
import { useStages } from '@/records/lookups';
import { t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { QUIET, QueryBody, Region } from './parts';
import { sendAgain, useAdWrite, useResultLog } from './results-data';
import { Problem, ResultBadge } from './results-parts';
import {
  type AdResultRow,
  isFiltered,
  type LogFilter,
  NO_FILTER,
  neverSent,
  PLATFORMS,
  RESULT_REASONS,
  RESULT_STATES,
} from './results-rules';
import {
  beforeLiveNote,
  eventName,
  fieldWords,
  nextTry,
  platformName,
  reasonName,
  reasonWords,
  sendAgainWords,
  stateName,
} from './results-words';
import { when } from './words';

function Row({ r }: { r: AdResultRow }) {
  const stages = useStages();
  const row = useRef<HTMLTableRowElement>(null);
  const write = useAdWrite<object, { id: string }>({
    send: sendAgain(r.id),
    row: true,
    words: (field, code) => (field === 'state' ? sendAgainWords(code, r.platform) : fieldWords(field, code)),
  });
  // a deleted stage keeps its name on the result (PADR-107 point 5): "Qualified (deleted)"
  const stage =
    r.stage_deleted && r.stage_label
      ? deletedName(r.stage_label)
      : r.stage_id
        ? stages.nameOf(r.stage_id)
        : undefined;
  const again = () =>
    void write.submit({}).then((done) => {
      if (!done) return;
      toast(t('ads.results.again.done', 'It will be sent again.'));
      // the button leaves with the refused state: focus stays on this row instead of falling to the page
      requestAnimationFrame(() => row.current?.focus());
    });
  return (
    <TableRow
      ref={row}
      tabIndex={-1}
      data-result={r.id}
      className="outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[color:var(--color-focus)]"
    >
      <TableCell className="whitespace-nowrap">
        <time dateTime={r.occurred_at}>{when(r.occurred_at)}</time>
      </TableCell>
      <TableCell>
        {platformName(r.platform)}
        {r.channel === 'whatsapp' ? (
          <span className={`${QUIET} block`}>{t('ads.log.whatsapp', 'WhatsApp ads')}</span>
        ) : null}
      </TableCell>
      <TableCell className="min-w-40">
        <span className="font-medium text-[var(--color-ink)]">{eventName(r.event)}</span>
        {stage ? <span className={`${QUIET} block`}>{stage}</span> : null}
        <span className={`${QUIET} block`}>
          <bdi dir="ltr" className="break-all">
            {r.target}
          </bdi>
        </span>
      </TableCell>
      <TableCell>
        {r.lead_id ? (
          <Link to={recordPath('inquiry', r.lead_id)} className={textLink} data-lead-link>
            {t('ads.log.openLead', 'Open')}
            <span className="sr-only">{` ${entityLabel('inquiry', 'one').toLocaleLowerCase()}`}</span>
          </Link>
        ) : (
          <span className={QUIET} data-lead="not-shown">
            {t('ads.log.notShown', 'Not shown')}
          </span>
        )}
      </TableCell>
      <TableCell className="min-w-56">
        <div className="flex flex-col items-start gap-1">
          <ResultBadge state={r.state} />
          {r.reason ? (
            <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
              {reasonWords(r.reason)}
            </span>
          ) : null}
          {r.provider_code ? (
            <span className={QUIET}>
              {t('ads.log.code', 'The platform’s code: {code}', { code: r.provider_code })}
            </span>
          ) : null}
          {neverSent(r) ? <span className={QUIET}>{beforeLiveNote()}</span> : null}
          {r.state === 'waiting' && r.next_attempt_at ? (
            <span className={QUIET}>{nextTry(when(r.next_attempt_at))}</span>
          ) : null}
          <Problem message={write.message} />
        </div>
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {r.value_sent ? (
          <bdi dir="ltr">{`${r.value_sent} ${r.currency_sent ?? ''}`.trim()}</bdi>
        ) : (
          <span className={QUIET}>—</span>
        )}
      </TableCell>
      <TableCell>
        {r.can_send_again ? (
          <Button
            variant="outline"
            size="sm"
            isPending={write.pending}
            data-send-again={r.id}
            onPress={again}
          >
            <Icon icon={RotateCcw} name="RotateCcw" className="size-4" />
            {t('ads.log.sendAgain', 'Send again')}
            <span className="sr-only">{`: ${eventName(r.event)}, ${stateName(r.state)}`}</span>
          </Button>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

export function Component() {
  const [filter, setFilter] = useState<LogFilter>(NO_FILTER);
  const list = useResultLog(filter);
  const filtered = isFiltered(filter);
  const label = t('ads.log.table', 'Results');
  const set = (change: Partial<LogFilter>) => setFilter((f) => ({ ...f, ...change }));
  return (
    <SettingsPage
      title={t('ads.log.title', 'Log')}
      description={t(
        'ads.log.description',
        'Every result sent to an ad platform, or held back, newest first. It shows no names, phone numbers or click ids.',
      )}
    >
      <section aria-label={t('ads.log.filters', 'Filters')} className="flex flex-wrap items-end gap-4">
        <div className="w-48">
          <SelectField
            name="platform"
            label={t('ads.log.filter.platform', 'Platform')}
            value={filter.platform || NONE}
            options={[
              { id: NONE, label: t('ads.log.filter.allPlatforms', 'All platforms') },
              ...PLATFORMS.map((p) => ({ id: p, label: platformName(p) })),
            ]}
            onChange={(v) => set({ platform: v === NONE ? '' : (v as LogFilter['platform']) })}
          />
        </div>
        <div className="w-48">
          <SelectField
            name="state"
            label={t('ads.log.filter.state', 'State')}
            value={filter.state || NONE}
            options={[
              { id: NONE, label: t('ads.log.filter.allStates', 'All states') },
              ...RESULT_STATES.map((s) => ({ id: s, label: stateName(s) })),
            ]}
            onChange={(v) => set({ state: v === NONE ? '' : (v as LogFilter['state']) })}
          />
        </div>
        <div className="w-64">
          <SelectField
            name="reason"
            label={t('ads.log.filter.reason', 'Reason')}
            value={filter.reason || NONE}
            options={[
              { id: NONE, label: t('ads.log.filter.allReasons', 'All reasons') },
              ...RESULT_REASONS.map((r) => ({ id: r, label: reasonName(r) })),
            ]}
            onChange={(v) => set({ reason: v === NONE ? '' : v })}
          />
        </div>
        <div className="ms-auto flex flex-wrap items-center gap-3">
          {list.dataUpdatedAt > 0 ? <DataAsOf value={new Date(list.dataUpdatedAt)} /> : null}
          <Button variant="outline" isPending={list.isFetching} onPress={() => void list.refetch()}>
            <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
            {t('ads.log.refresh', 'Read again')}
          </Button>
        </div>
      </section>
      <QueryBody
        resource={t('ads.results.thisPage', 'ad results')}
        query={list}
        isEmpty={list.rows.length === 0}
        loading="table"
        rows={6}
        empty={
          <EmptyPlace
            icon={ListX}
            iconName="ListX"
            title={
              filtered
                ? t('ads.log.empty.filtered', 'Nothing matches this filter.')
                : t('ads.log.empty.title', 'No results yet')
            }
            description={
              filtered
                ? t('ads.log.empty.filtered.help', 'Try another state or reason, or show everything.')
                : t('ads.log.empty.description', 'They appear here after the waiting time of a rule.')
            }
            action={
              filtered ? (
                <Button variant="outline" onPress={() => setFilter(NO_FILTER)}>
                  {t('ads.log.clear', 'Show everything')}
                </Button>
              ) : undefined
            }
          />
        }
      >
        <Region label={label}>
          <Table>
            <TableCaption className="sr-only">{label}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('ads.log.col.time', 'Time')}</TableHead>
                <TableHead scope="col">{t('ads.log.col.platform', 'Platform')}</TableHead>
                <TableHead scope="col">{t('ads.log.col.event', 'Event')}</TableHead>
                <TableHead scope="col">{entityLabel('inquiry', 'one')}</TableHead>
                <TableHead scope="col">{t('ads.log.col.state', 'State')}</TableHead>
                <TableHead scope="col">{t('ads.log.col.value', 'Value')}</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">{t('ads.log.col.actions', 'Actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.rows.map((r) => (
                <Row key={r.id} r={r} />
              ))}
            </TableBody>
          </Table>
        </Region>
        <p className={`${QUIET} mt-2`} data-values-note>
          {t('ads.log.valuesNote', 'Values show only to people who may see revenue.')}
        </p>
        <LoadMoreFooter list={list} />
      </QueryBody>
    </SettingsPage>
  );
}
