// The records behind one funnel count, in a side sheet. The answer is the normal Lead list for that cell, shown through
// the same record rules as the Leads list (so a viewer without access to Leads gets an empty page, by design). Each
// record is a link to its Lead screen, labelled the way the Leads list labels it: the stage, with outcome, source,
// Location and date. No name is in this answer, so none is shown.

import { Inbox } from 'lucide-react';
import { ApiError, problemMessage } from '@/api/errors';
import { ErrorState, LoadingState, NotPermittedState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { formatDate } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, StatusBadge } from '@/records/display';
import { createdDetail, linkName } from '@/records/link-name';
import { LoadMoreFooter, RowLink } from '@/records/load-more-table';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { outcomeOf } from '@/records/outcome';
import { lower, t } from '@/records/t';
import { sourceLabel } from '../lead/shared';
import { type CellRef, useCellInquiries } from './data';
import { monthLabel, stepWord, unknownLocation } from './words';

/** One sheet for the whole screen. `cell` stays set while the sheet slides out, so its words do not change mid-exit. */
export function CellSheet({
  cell,
  isOpen,
  onOpenChange,
}: {
  cell: CellRef | null;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <SheetContent isOpen={isOpen} onOpenChange={onOpenChange} side="end" className="w-full">
      {cell ? <CellBody cell={cell} /> : null}
    </SheetContent>
  );
}

function CellBody({ cell }: { cell: CellRef }) {
  const locations = useLocations();
  const place = locations.nameOf(cell.locationId) ?? unknownLocation();
  return (
    <>
      <SheetHeader>
        <SheetTitle>
          {t('reports.cell.title', '{step} in {month}', {
            step: stepWord(cell.step),
            month: monthLabel(cell.period),
          })}
        </SheetTitle>
        <SheetDescription>{place}</SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        <CellList cell={cell} />
      </div>
      <SheetFooter>
        <Button slot="close" variant="outline">
          {t('reports.cell.close', 'Close')}
        </Button>
      </SheetFooter>
    </>
  );
}

function CellList({ cell }: { cell: CellRef }) {
  const list = useCellInquiries(cell);
  const stages = useStages();
  const locations = useLocations();
  const lead = entityLabel('inquiry', 'one');
  // wait for the stage names too, so a row never flashes "Unknown stage"
  if (list.status === 'pending' || (list.status === 'success' && stages.isLoading)) {
    return <LoadingState variant="list" rows={4} />;
  }
  if (list.status === 'error') {
    if (outcomeOf(list.error) === 'forbidden') {
      return <NotPermittedState resource={t('reports.thisReport', 'this report')} />;
    }
    return (
      <ErrorState
        title={t('reports.cell.error', 'We could not load these records')}
        description={
          list.error instanceof ApiError
            ? problemMessage(list.error)
            : t(
                'reports.error.offline',
                'We could not reach the server. Check your connection and try again.',
              )
        }
        correlationId={list.error instanceof ApiError ? (list.error.correlationId ?? undefined) : undefined}
        onRetry={() => void list.refetch()}
      />
    );
  }
  if (list.rows.length === 0 && !list.hasNextPage) {
    return (
      <EmptyPlace
        icon={Inbox}
        iconName="Inbox"
        title={t('reports.cell.empty', 'No records you can open in this cell')}
        description={t(
          'reports.cell.emptyDescription',
          'Records in Locations you cannot open, or that are on hold, are not listed.',
        )}
      />
    );
  }
  return (
    <div>
      <ul className="flex flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-panel)] border border-[var(--color-line)]">
        {list.rows.map((row) => {
          const stage = stages.nameOf(row.stage_id) ?? unknownStage();
          const created = formatDate(row.created_at, locations.placeFor(row.location_id));
          const where = locations.nameOf(row.location_id);
          const source = sourceLabel(row.first_touch.source_category);
          return (
            <li key={row.id} className="flex flex-col gap-1 px-4 py-3" data-record-id={row.id}>
              <div className="flex flex-wrap items-center gap-2">
                <RowLink
                  to={recordPath('inquiry', row.id)}
                  aria-label={linkName([stage], [lower(lead), createdDetail(created), where])}
                >
                  {stage}
                </RowLink>
                <StatusBadge status={row.outcome} />
              </div>
              <p className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
                {[source, where, created].filter(Boolean).join(' · ')}
              </p>
            </li>
          );
        })}
      </ul>
      <LoadMoreFooter list={list} />
    </div>
  );
}
