// The workflows section: runs by workflow, month, state, reason and who started them. The report needs the reports and
// the workflows permissions for the whole tenant; without them this section says so and the rest of the page is
// untouched. Ids, codes and counts only: an id is never shown as a name (a workflow with no name is "Workflow 2").
import { Info } from 'lucide-react';
import { useMemo } from 'react';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { Icon } from '@/components/ui/icon';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { num, t } from '@/records/t';
import { useWorkflowReport, type WorkflowData } from './data';
import { ReportBody, TableRegion } from './parts';
import type { MonthRange } from './range';
import { groupWorkflows } from './rows-more';
import { monthLabel } from './words';
import { originWord, runReasonWord, runStateWord, workflowNumberWord } from './words-more';

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end tabular-nums';
const TEXT = 'border-b border-[var(--color-line)] px-3 py-2 text-start';
const COLUMNS = 6;

function Note({ children, kind }: { children: string; kind: string }) {
  return (
    <p
      data-note={kind}
      className="mb-3 flex items-start gap-2 text-[length:var(--text-xs)] text-[var(--color-muted)]"
    >
      <Icon icon={Info} name="Info" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

export function WorkflowsSection({ range }: { range: MonthRange }) {
  const query = useWorkflowReport(range);
  const data: WorkflowData | undefined = query.data;
  // run facts are kept for 13 months: a range that starts earlier is partly empty for that reason
  const early = data ? range.from < data.retainedFrom.slice(0, 10) : false;
  return (
    <DashboardSection
      title={t('reports.workflows.title', 'Workflow runs')}
      subtitle={t('reports.workflows.subtitle', 'How many runs each workflow had, and how they ended.')}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      {data && early ? (
        <Note kind="retained">{t('reports.workflows.retained', 'Run facts are kept for 13 months.')}</Note>
      ) : null}
      {data?.truncated ? (
        <Note kind="truncated">
          {t('reports.workflows.truncated', 'Later months are cut. Choose fewer months to see them.')}
        </Note>
      ) : null}
      <ReportBody query={query} isEmpty={data?.rows.length === 0}>
        {data ? <WorkflowTable rows={data.rows} /> : null}
      </ReportBody>
    </DashboardSection>
  );
}

function WorkflowTable({ rows }: { rows: WorkflowData['rows'] }) {
  const groups = useMemo(() => groupWorkflows(rows), [rows]);
  const caption = t(
    'reports.workflows.caption',
    'Runs by workflow, month, state, reason and who started them',
  );
  return (
    <TableRegion label={caption}>
      <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('reports.col.month', 'Month')}</TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.workflows.col.version', 'Version')}
          </TableHead>
          <TableHead scope="col">{t('reports.workflows.col.state', 'State')}</TableHead>
          <TableHead scope="col">{t('reports.workflows.col.reason', 'Reason')}</TableHead>
          <TableHead scope="col">{t('reports.workflows.col.origin', 'Started by')}</TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.workflows.col.runs', 'Runs')}
          </TableHead>
        </TableRow>
      </TableHeader>
      {groups.map((group) => (
        <TableBody key={group.workflowId}>
          <TableRow>
            <TableHead
              scope="rowgroup"
              colSpan={COLUMNS}
              className="h-9 bg-[var(--color-canvas)] font-semibold text-[var(--color-ink)]"
            >
              {group.name ?? workflowNumberWord(group.number)}
            </TableHead>
          </TableRow>
          {group.rows.map((row) => (
            <TableRow key={`${row.period}|${row.version}|${row.state}|${row.reason ?? ''}|${row.origin}`}>
              <TableHead
                scope="row"
                className="h-auto whitespace-nowrap py-2 font-normal text-[var(--color-ink)]"
              >
                {monthLabel(row.period)}
              </TableHead>
              <td className={NUM}>{num(row.version)}</td>
              <td className={TEXT}>{runStateWord(row.state)}</td>
              <td className={TEXT}>{runReasonWord(row.reason)}</td>
              <td className={TEXT}>{originWord(row.origin)}</td>
              <td className={NUM} data-col="runs">
                {num(row.runs)}
              </td>
            </TableRow>
          ))}
        </TableBody>
      ))}
    </TableRegion>
  );
}
