// The queues section: what waits for a person, one row per queue in a compact table (Queue, Waiting, Oldest, Open),
// grouped under small headings. Only the queues the API returns are drawn: a queue the viewer may not open is absent
// from the answer, so it is absent here (no zero, no "hidden" row), and a queue this version has no name for is left
// out too. A count that is capped says "at least"; a queue that cannot be counted yet says so in muted words; nothing
// is ever shown as 0 that was not counted. The four Unite sync queues open the Needs attention screen, on the tab that
// holds them, and the leads that need attention open the Needs attention page on its "Leads not added yet" tab with both lists (M16-07): the
// others (form answers, held conversations, both failed-work queues and import review) have no link yet. Read live: "Data as of" is the read.
import { ListChecks } from 'lucide-react';
import { Link } from 'react-router';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyPlace } from '@/records/display';
import { textLink } from '@/records/link-style';
import { num, t } from '@/records/t';
import { type QueuesData, useQueuesReport } from './data';
import { ReportBody, TableRegion } from './parts';
import { ageOf, type KnownQueue, QUEUE_GROUPS, queueLink } from './rows-more';
import { ageWord, queueGroupWord, queueLabel } from './words-more';

const CELL = 'border-b border-[var(--color-line)] px-3 py-2 align-top';
const MUTED = 'text-[var(--color-muted)]';

export function QueuesSection() {
  const query = useQueuesReport();
  const data: QueuesData | undefined = query.data;
  return (
    <DashboardSection
      title={t('reports.queues.title', 'Queues')}
      subtitle={t('reports.queues.subtitle', 'What is waiting for someone to look at it.')}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      <ReportBody
        query={query}
        isEmpty={data?.queues.length === 0}
        rows={4}
        empty={
          <EmptyPlace
            icon={ListChecks}
            iconName="ListChecks"
            title={t('reports.queues.empty.title', 'No queues to show')}
            description={t('reports.queues.empty.description', 'Queues you can open appear here.')}
          />
        }
      >
        {data ? <QueueTable queues={data.queues} readAt={query.dataUpdatedAt} /> : null}
      </ReportBody>
    </DashboardSection>
  );
}

/** A cell with nothing to say: a dash for the eye, a word for a screen reader. */
function None() {
  return (
    <>
      <span aria-hidden="true" className={MUTED}>
        —
      </span>
      <span className="sr-only">{t('reports.queues.none', 'None')}</span>
    </>
  );
}

function QueueTable({ queues, readAt }: { queues: KnownQueue[]; readAt: number }) {
  const caption = t(
    'reports.queues.caption',
    'Queues, how many are waiting and how long the oldest has waited',
  );
  const groups = QUEUE_GROUPS.map((g) => ({
    group: g.group,
    rows: g.keys.flatMap((key) => queues.filter((q) => q.key === key)),
  })).filter((g) => g.rows.length > 0);
  return (
    <TableRegion label={caption}>
      <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('reports.queues.col.queue', 'Queue')}</TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.queues.col.waiting', 'Waiting')}
          </TableHead>
          <TableHead scope="col">{t('reports.queues.col.oldest', 'Oldest')}</TableHead>
          <TableHead scope="col">{t('reports.queues.col.open', 'Open')}</TableHead>
        </TableRow>
      </TableHeader>
      {groups.map((g) => (
        <TableBody key={g.group} data-group={g.group}>
          <TableRow>
            <TableHead
              scope="rowgroup"
              colSpan={4}
              className="h-9 bg-[var(--color-canvas)] font-semibold text-[var(--color-ink)]"
            >
              {queueGroupWord(g.group)}
            </TableHead>
          </TableRow>
          {g.rows.map((q) => (
            <QueueRow key={q.key} queue={q} readAt={readAt} />
          ))}
        </TableBody>
      ))}
    </TableRegion>
  );
}

function QueueRow({ queue, readAt }: { queue: KnownQueue; readAt: number }) {
  const label = queueLabel(queue.key);
  const link = queueLink(queue.key);
  const available = queue.status === 'ok' && queue.count !== null;
  const count = queue.count ?? 0;
  const age = available && count > 0 && queue.oldestAt ? ageOf(queue.oldestAt, readAt) : null;
  return (
    <TableRow data-queue={queue.key}>
      <TableHead scope="row" className="h-auto py-2 align-top font-normal text-[var(--color-ink)]">
        {label}
      </TableHead>
      <td className={`${CELL} text-end tabular-nums`} data-col="waiting">
        {!available ? (
          <span className={MUTED}>{t('reports.queues.notAvailable', 'Not available yet')}</span>
        ) : queue.capped ? (
          <span className="font-medium text-[var(--color-ink)]">
            {t('reports.queues.atLeast', 'At least {count}', { count: num(count) })}
          </span>
        ) : (
          <span className="font-medium text-[var(--color-ink)]">{num(count)}</span>
        )}
      </td>
      <td className={`${CELL} whitespace-nowrap`} data-col="oldest">
        {age ? ageWord(age) : <None />}
      </td>
      <td className={CELL} data-col="open">
        {available && link ? (
          <Link
            to={link}
            className={textLink}
            aria-label={t('reports.queues.openNamed', 'Open the list: {queue}', { queue: label })}
          >
            {t('reports.queues.open', 'Open the list')}
          </Link>
        ) : null}
      </td>
    </TableRow>
  );
}
