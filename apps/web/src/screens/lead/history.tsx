// /leads/:id/history: the stage moves of a Lead (M1-18b), most recent first. The API sends them oldest first and
// does not page them, so the order is turned round here. A move carries ids only: stages and the lost reason come
// from lookups ("Unknown stage" / "Unknown reason" when a lookup is refused, never an id). A move has no Location,
// so its time uses the zone of the Lead the tab already loaded. The first move has no "from" stage: it reads
// "Started in ...". The Lost reason column is drawn only when a move has one. Read-only: moving a stage is M1-18c.
import { History as HistoryIcon } from 'lucide-react';
import { api } from '@/api/client';
import { RecordSection } from '@/components/patterns/record-page';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { EmptyPlace, StatusBadge } from '@/records/display';
import { outcomeWord } from '@/records/filters';
import { useCursorList } from '@/records/hooks';
import { useLocations } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import {
  type Lead,
  LeadTab,
  type StageChange,
  unknownReason,
  unknownStage,
  useLostReasons,
  useStages,
} from './shared';

function change(move: StageChange, nameOf: (id: string | null) => string | undefined): string {
  const to = nameOf(move.to_stage_id) ?? unknownStage();
  if (!move.from_stage_id) return t('leads.history.started', 'Started in {to}', { to });
  return t('leads.history.moved', '{from} to {to}', {
    from: nameOf(move.from_stage_id) ?? unknownStage(),
    to,
  });
}

function StageHistory({ lead }: { lead: Lead }) {
  const list = useCursorList<StageChange>({
    key: ['inquiries', lead.id, 'stage-history'],
    // the list is not paged: no cursor is sent
    fetcher: () => api().GET('/v1/inquiries/{id}/stage-history', { params: { path: { id: lead.id } } }),
  });
  const locations = useLocations();
  const stages = useStages();
  const hasReason = list.rows.some((m) => m.lost_reason_id);
  const reasons = useLostReasons(hasReason);
  const zone = locations.zoneFor(lead.location_id);
  const newestFirst = [...list.rows].reverse();
  // wait for the stages (and the reasons, when a move has one) so no row flashes "Unknown stage"
  const gate = {
    status:
      list.status === 'success' && (stages.isLoading || reasons.isLoading)
        ? ('pending' as const)
        : list.status,
    error: list.error,
    refetch: list.refetch,
  };
  const leadWord = lower(entityLabel('inquiry', 'one'));
  return (
    <RecordSection title={t('leads.history.title', 'Stage history')}>
      <RecordList
        query={gate}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={HistoryIcon}
            iconName="History"
            title={t('leads.history.empty.title', 'No stage changes for this {lead} yet', { lead: leadWord })}
            description={t(
              'leads.history.empty.description',
              'Each move to another stage will appear here, newest first.',
            )}
          />
        }
      >
        <div className="overflow-x-auto">
          <Table aria-label={t('leads.history.title', 'Stage history')}>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>{t('leads.history.col.when', 'Date')}</TableHead>
                <TableHead>{t('leads.history.col.change', 'Change')}</TableHead>
                <TableHead>{t('leads.history.col.outcome', 'Outcome')}</TableHead>
                {hasReason ? <TableHead>{t('leads.history.col.reason', 'Lost reason')}</TableHead> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {newestFirst.map((move) => (
                <TableRow key={move.id}>
                  <TableCell className="whitespace-nowrap tabular-nums">
                    {formatDateTime(move.changed_at, zone)}
                  </TableCell>
                  <TableCell className="min-w-48">{change(move, stages.nameOf)}</TableCell>
                  <TableCell>
                    {move.outcome === 'open' ? (
                      // moving between open stages is the usual case: plain words, so only won and lost stand out
                      <span className="text-[var(--color-muted)]">{outcomeWord('open')}</span>
                    ) : (
                      <StatusBadge status={move.outcome} />
                    )}
                  </TableCell>
                  {hasReason ? (
                    <TableCell>
                      {move.lost_reason_id ? (reasons.nameOf(move.lost_reason_id) ?? unknownReason()) : null}
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </RecordList>
    </RecordSection>
  );
}

export function Component() {
  return <LeadTab>{(lead) => <StageHistory lead={lead} />}</LeadTab>;
}
