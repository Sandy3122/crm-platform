// Ads > Meaning of values > "Waiting for a meaning" (M16-07, A3b). API: GET /v1/tracking/unmapped-values?name= (`tracking.manage`;
// one URL name at a time). The values that came in with a web address and that no meaning matches yet, with how many leads
// each came with, most first. "Give a meaning" opens the same sheet as "Add a meaning" with the URL value and the value filled
// in. A value is shown here and nowhere else: never in the address, the title, storage or a log. Designed states: loading,
// no URL values, nothing waiting, values you may not see, more than shown, values left out because they look personal,
// error with a retry, and a search box above 20 rows.
import { type RefObject, useMemo, useState } from 'react';
import { DataAsOf } from '@/components/patterns/dashboard-section';
import { RecordSection } from '@/components/patterns/record-page';
import { LoadingState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyPlace } from '@/records/display';
import { SelectField } from '@/records/form-fields';
import { useUrlValues } from './data';
import { useUnmapped } from './fill-data';
import { chosenName, waitingNames } from './fill-rules';
import {
  waitingActionsHead,
  waitingCount,
  waitingDescription,
  waitingEmpty,
  waitingEmptyTitle,
  waitingGive,
  waitingGiveNamed,
  waitingLeadsHead,
  waitingMore,
  waitingName,
  waitingNoNames,
  waitingNoNamesTitle,
  waitingOmitted,
  waitingOmittedTitle,
  waitingPersonal,
  waitingSearch,
  waitingTitle,
  waitingValueHead,
} from './fill-words';
import { NoMatch, QUIET, Region, SearchBox, SectionProblem } from './parts';
import { matching, needsSearch } from './rules';

function Values({
  name,
  mayChange,
  onGive,
}: {
  name: string;
  mayChange: boolean;
  onGive: (name: string, value: string) => void;
}) {
  const query = useUnmapped(name);
  const [search, setSearch] = useState('');
  const rows = query.data?.data ?? [];
  const q = needsSearch(rows.length) ? search : '';
  const shown = useMemo(() => matching(rows, q, (r) => r.value), [rows, q]);
  if (query.status === 'pending') return <LoadingState variant="table" rows={3} />;
  if (query.status === 'error')
    return <SectionProblem error={query.error} onRetry={() => void query.refetch()} />;
  const { omitted, more, looks_personal_count: personal } = query.data;
  if (omitted) return <EmptyPlace title={waitingOmittedTitle()} description={waitingOmitted()} />;
  if (rows.length === 0)
    return (
      <div className="flex flex-col gap-3">
        <EmptyPlace title={waitingEmptyTitle()} description={waitingEmpty()} />
        {personal > 0 ? <p className={QUIET}>{waitingPersonal(personal)}</p> : null}
      </div>
    );
  return (
    <div className="flex flex-col gap-3">
      {needsSearch(rows.length) ? (
        <SearchBox label={waitingSearch()} value={search} onChange={setSearch} />
      ) : null}
      {shown.length === 0 ? (
        <NoMatch />
      ) : (
        <Region label={waitingTitle()}>
          <Table aria-label={waitingTitle()}>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{waitingValueHead()}</TableHead>
                <TableHead scope="col">{waitingLeadsHead()}</TableHead>
                {mayChange ? (
                  <TableHead scope="col">
                    <span className="sr-only">{waitingActionsHead()}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((r) => (
                <TableRow key={r.value} data-kind="waiting">
                  <TableCell className="align-top">
                    <bdi className="[overflow-wrap:anywhere] text-[length:var(--text-sm)] text-[var(--color-ink)]">
                      {r.value}
                    </bdi>
                  </TableCell>
                  <TableCell className="whitespace-nowrap align-top tabular-nums">
                    {waitingCount(r.leads)}
                  </TableCell>
                  {mayChange ? (
                    <TableCell className="align-top">
                      <div className="flex sm:justify-end">
                        <Button
                          variant="outline"
                          size="sm"
                          aria-label={waitingGiveNamed(r.value)}
                          onPress={() => onGive(name, r.value)}
                        >
                          {waitingGive()}
                        </Button>
                      </div>
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Region>
      )}
      {more ? <p className={QUIET}>{waitingMore()}</p> : null}
      {personal > 0 ? <p className={QUIET}>{waitingPersonal(personal)}</p> : null}
      {query.dataUpdatedAt > 0 ? <DataAsOf value={new Date(query.dataUpdatedAt)} /> : null}
    </div>
  );
}

export function WaitingTab({
  headingRef,
  mayChange,
  onGive,
}: {
  headingRef: RefObject<HTMLHeadingElement | null>;
  mayChange: boolean;
  onGive: (name: string, value: string) => void;
}) {
  const urlValues = useUrlValues();
  const names = useMemo(() => waitingNames(urlValues.data ?? []), [urlValues.data]);
  const [chosen, setChosen] = useState('');
  const name = chosenName(names, chosen);
  return (
    <RecordSection headingRef={headingRef} title={waitingTitle()} description={waitingDescription()}>
      {urlValues.status === 'pending' ? (
        <LoadingState variant="table" rows={3} />
      ) : urlValues.status === 'error' ? (
        <SectionProblem error={urlValues.error} onRetry={() => void urlValues.refetch()} />
      ) : names.length === 0 ? (
        <EmptyPlace title={waitingNoNamesTitle()} description={waitingNoNames()} />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="max-w-sm">
            <SelectField
              name="waiting_name"
              label={waitingName()}
              value={name}
              options={names.map((n) => ({ id: n, label: n }))}
              onChange={setChosen}
            />
          </div>
          <Values key={name} name={name} mayChange={mayChange} onGive={onGive} />
        </div>
      )}
    </RecordSection>
  );
}
