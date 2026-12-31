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
import { deletedName } from '@/records/delete-words';
import { EmptyPlace, StatusBadge } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { type Lead, LeadTab, type StageChange, unknownReason, useLostReasons } from './shared';

/** A stage of a move: its live name, or the kept name of a deleted one ("Qualified (deleted)", PADR-107 point 5). */
function stageOf(
  id: string | null,
  label: string | undefined,
  deleted: boolean | undefined,
  nameOf: (id: string | null) => string | undefined,
): string {
  if (deleted && label) return deletedName(label);
  return nameOf(id) ?? unknownStage();
}

function change(move: StageChange, nameOf: (id: string | null) => string | undefined): string {
  const to = stageOf(move.to_stage_id, move.to_stage_label, move.to_stage_deleted, nameOf);
  // the first move has no stage before it; a move whose earlier stage was deleted has its kept name
  if (!move.from_stage_id && !move.from_stage_deleted)
    return t('leads.history.started', 'Started in {to}', { to });
  return t('leads.history.moved', '{from} to {to}', {
    from: stageOf(move.from_stage_id, move.from_stage_label, move.from_stage_deleted, nameOf),
    to,
  });
}

function reasonOf(move: StageChange, nameOf: (id: string) => string | undefined): string | null {
  if (move.lost_reason_deleted && move.lost_reason_label) return deletedName(move.lost_reason_label);
  return move.lost_reason_id ? (nameOf(move.lost_reason_id) ?? unknownReason()) : null;
}

function StageHistory({ lead }: { lead: Lead }) {
  const list = useCursorList<StageChange>({
    key: ['inquiries', lead.id, 'stage-history'],
    // the list is not paged: no cursor is sent
    fetcher: () => api().GET('/v1/inquiries/{id}/stage-history', { params: { path: { id: lead.id } } }),
  });
  const locations = useLocations();
  const stages = useStages();
  const hasReason = list.rows.some((m) => m.lost_reason_id || m.lost_reason_deleted);
  const reasons = useLostReasons(hasReason);
  const zone = locations.placeFor(lead.location_id);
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
                  <TableCell className="tabular-nums sm:whitespace-nowrap">
                    {formatDateTime(move.changed_at, zone)}
                  </TableCell>
                  <TableCell className="sm:min-w-48">{change(move, stages.nameOf)}</TableCell>
                  <TableCell>
                    <StatusBadge status={move.outcome} />
                  </TableCell>
                  {hasReason ? <TableCell>{reasonOf(move, reasons.nameOf)}</TableCell> : null}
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
