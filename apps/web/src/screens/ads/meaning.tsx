// Ads > Meaning of values (M16-07, A3a). API: /v1/tracking/value-maps, /v1/tracking/source-rules (each with /order) and
// /v1/tracking/fields (`tracking.manage`). Two tabs. "Meanings": when a URL value is exactly, or starts with, a text, set a
// choice field of the {lead} to an option; the first meaning in the list wins for a field. "Lead source": the rules in
// order; the first rule that fits decides the source. A change works for new {leads} from now on.
//
// Designed states: loading, empty (with an example), error with a retry, refused (403), saving, a refusal in words at its
// field, 412 (Reload keeps what was typed), a warning that never stops a save (looks personal, ignored value, archived field,
// retired option), data as of, and a search box above 20 rows. Order is two buttons per row, saved with all the ids; a list
// that changed meanwhile says so and is read again. A URL value, a text and a field are never in the address, the title or
// browser storage.
import { useQueryClient } from '@tanstack/react-query';
import { Plus, TriangleAlert } from 'lucide-react';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, isForbidden } from '@/api/errors';
import { useAnnouncer } from '@/components/patterns/announcer';
import { DataAsOf } from '@/components/patterns/dashboard-section';
import { OrderButtons } from '@/components/patterns/order-buttons';
import { RecordSection } from '@/components/patterns/record-page';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { FormSheet } from '@/records/form-sheet';
import { num, t } from '@/records/t';
import { SettingsPage } from '../settings/frame';
import { useMayChangeTracking, useUrlValues } from './data';
import { type Preview, useFillState, usePreviewFill } from './fill-data';
import { FillDialog } from './fill-dialog';
import { isRefusal } from './fill-rules';
import { fillButton, stoppedLine, waitingTab } from './fill-words';
import {
  deleteOne,
  type Kind,
  type MapRow,
  type Ordered,
  orderOne,
  RESOURCE,
  type RuleRow,
  useChoiceFields,
  useMaps,
  useMeaningWrite,
  useRules,
} from './meaning-data';
import { MeaningForm } from './meaning-form';
import { moved } from './meaning-rules';
import {
  alreadyDeleted,
  clearSearchNote,
  leadsTitle,
  leadsWord,
  mapSentence,
  movedWords,
  orderRefusal,
  pageDescription,
  pageTitle,
  ruleSentence,
  savedToast,
  sourceTitle,
  warningWords,
} from './meaning-words';
import { AdsProblem, NoMatch, QUIET, QueryBody, Region, SearchBox, SectionProblem } from './parts';
import { matching, needsSearch } from './rules';
import { WaitingTab } from './waiting';
import { leadWord } from './words';

/** One row of either list, as the table draws it. */
interface Line {
  id: string;
  /** what the row is, for the name of a button */
  name: string;
  sentence: string;
  tags: string[];
  warnings: readonly string[];
}

function MeaningTable({
  kind,
  title,
  lines,
  mayChange,
  waiting,
  onEdit,
  onDelete,
  announce,
}: {
  kind: Kind;
  title: string;
  lines: readonly Line[];
  mayChange: boolean;
  waiting: boolean;
  onEdit: (id: string) => void;
  onDelete: (id: string) => void;
  announce: (text: string) => void;
}) {
  const [search, setSearch] = useState('');
  const order = useMeaningWrite<{ ids: string[] }, Ordered>({
    kind,
    send: orderOne(kind),
    messageFor: orderRefusal,
  });
  // a move that the server refused means the list on screen is old: read it again, so the next press works
  const latest = useRef(order);
  latest.current = order;
  useEffect(() => {
    if (order.failures > 0) void latest.current.refresh();
  }, [order.failures]);
  const ids = lines.map((l) => l.id);
  // the search counts only while its box is shown (a list that shrank under 20 rows forgets it)
  const q = needsSearch(lines.length) ? search : '';
  const shown = useMemo(() => matching(lines, q, (l) => l.sentence), [lines, q]);
  const move = async (id: string, by: -1 | 1) => {
    const next = moved(ids, id, by);
    if (next && (await order.submit({ ids: next }))) announce(movedWords(next.indexOf(id) + 1, next.length));
  };
  const showActions = mayChange || waiting;
  // moving a row inside a filtered list would be a guess about the rows that are hidden
  const filtering = q.trim() !== '';
  return (
    <div className="flex flex-col gap-3">
      {needsSearch(lines.length) ? (
        <SearchBox label={t('ads.meaning.search', 'Search the list')} value={search} onChange={setSearch} />
      ) : null}
      {filtering && showActions ? <p className={QUIET}>{clearSearchNote()}</p> : null}
      {order.message ? (
        <p
          role="alert"
          className="text-[length:var(--text-sm)] text-[var(--color-danger)]"
          data-order-message
        >
          {order.message}
        </p>
      ) : null}
      {shown.length === 0 ? (
        <NoMatch />
      ) : (
        <Region label={title}>
          <Table aria-label={title}>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">
                  {kind === 'map'
                    ? t('ads.meaning.col.meaning', 'Meaning')
                    : t('ads.meaning.col.rule', 'Rule')}
                </TableHead>
                {showActions ? (
                  <TableHead scope="col">
                    <span className="sr-only">{t('ads.meaning.col.actions', 'Order and actions')}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((line) => (
                <TableRow key={line.id} data-row-id={line.id} data-kind={kind}>
                  <TableCell className="align-top">
                    <p className="break-words text-[length:var(--text-sm)] text-[var(--color-ink)]">
                      {line.sentence}
                    </p>
                    {line.tags.length > 0 ? (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {line.tags.map((tag) => (
                          <Badge key={tag} variant="secondary" className="whitespace-nowrap">
                            {tag}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                    {line.warnings.map((w) => (
                      <p
                        key={w}
                        data-warning={w}
                        className="mt-1 flex items-start gap-1.5 text-[length:var(--text-sm)] text-[var(--color-warning)]"
                      >
                        <Icon icon={TriangleAlert} name="TriangleAlert" className="mt-0.5 size-4 shrink-0" />
                        {warningWords(w)}
                      </p>
                    ))}
                  </TableCell>
                  {showActions ? (
                    <TableCell className="align-top">
                      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                        {filtering ? null : (
                          <OrderButtons
                            name={line.name}
                            index={ids.indexOf(line.id)}
                            count={ids.length}
                            pending={order.pending || waiting}
                            onMove={(by) => void move(line.id, by)}
                          />
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          isDisabled={waiting}
                          aria-label={t('ads.meaning.edit.named', 'Edit {name}', { name: line.name })}
                          onPress={() => onEdit(line.id)}
                        >
                          {t('ads.meaning.edit', 'Edit')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          isDisabled={waiting}
                          aria-label={t('ads.meaning.delete.named', 'Delete {name}', { name: line.name })}
                          onPress={() => onDelete(line.id)}
                        >
                          {t('ads.meaning.delete', 'Delete')}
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
    </div>
  );
}

interface TabProps {
  mayChange: boolean;
  waiting: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onEdit: (id: string) => void;
  onDelete: (id: string) => void;
  announce: (text: string) => void;
}

function MapsTab(props: TabProps) {
  const maps = useMaps();
  const fields = useChoiceFields();
  const lines = useMemo<Line[]>(() => {
    const byId = new Map((fields.data ?? []).map((f) => [f.id, f]));
    return (maps.data ?? []).map((m: MapRow) => {
      const f = byId.get(m.field_id);
      const sentence = mapSentence({
        url_name: m.url_name,
        match: m.match,
        pattern: m.pattern,
        field: f?.label ?? null,
        option: f?.options.find((o) => o.id === m.option_id)?.label ?? null,
      });
      return {
        id: m.id,
        name: `${m.url_name} ${m.pattern}`,
        sentence,
        tags: m.case_sensitive ? [t('ads.meaning.case.tag', 'Capital letters matter')] : [],
        warnings: m.warnings,
      };
    });
  }, [maps.data, fields.data]);
  // a row names its field and option, so the rows wait for the choice fields: a field not read yet is not "gone"
  const waitingFields =
    maps.status === 'success' && (maps.data?.length ?? 0) > 0 && fields.status !== 'success';
  const title = t('ads.meaning.maps.title', 'Meanings');
  return (
    <RecordSection
      headingRef={props.headingRef}
      title={title}
      description={t(
        'ads.meaning.maps.description',
        'When two meanings set the same field, the first one in this list wins.',
      )}
      {...(maps.status === 'success'
        ? { action: <Badge variant="secondary">{num(lines.length)}</Badge> }
        : {})}
    >
      {waitingFields ? (
        fields.status === 'error' ? (
          <SectionProblem error={fields.error} onRetry={() => void fields.refetch()} />
        ) : (
          <LoadingState variant="table" rows={3} />
        )
      ) : (
        <QueryBody
          query={maps}
          isEmpty={lines.length === 0}
          loading="table"
          empty={
            <EmptyPlace
              title={t('ads.meaning.maps.empty.title', 'No meanings yet')}
              description={t(
                'ads.meaning.maps.empty',
                'Values are saved as they arrive. A meaning sets a field for you. Example: when utm_campaign starts with gimplant, set Product to Implants.',
              )}
            />
          }
        >
          <MeaningTable kind="map" title={title} lines={lines} {...props} />
          {maps.dataUpdatedAt > 0 ? <DataAsOf value={new Date(maps.dataUpdatedAt)} /> : null}
        </QueryBody>
      )}
    </RecordSection>
  );
}

function RulesTab(props: TabProps) {
  const rules = useRules();
  const lines = useMemo<Line[]>(
    () =>
      (rules.data ?? []).map((r: RuleRow) => ({
        id: r.id,
        name: `${r.url_name} ${r.pattern ?? ''}`.trim(),
        sentence: ruleSentence(r),
        tags: r.standard ? [t('ads.meaning.standard', 'Standard')] : [],
        warnings: r.warnings,
      })),
    [rules.data],
  );
  const title = sourceTitle();
  return (
    <RecordSection
      headingRef={props.headingRef}
      title={title}
      description={t(
        'ads.meaning.rules.description',
        'The first rule that fits decides the source. Rules work for new {leads} that come from your website.',
        { leads: leadsWord() },
      )}
      {...(rules.status === 'success'
        ? { action: <Badge variant="secondary">{num(lines.length)}</Badge> }
        : {})}
    >
      <QueryBody
        query={rules}
        isEmpty={lines.length === 0}
        loading="table"
        empty={
          <EmptyPlace
            title={t('ads.meaning.rules.empty.title', 'No source rules')}
            description={t(
              'ads.meaning.rules.empty',
              'A rule says which source a {lead} has when its web address carries a value. Example: when utm_source is exactly google, the source is Google Ads.',
              { lead: leadWord() },
            )}
          />
        }
      >
        <MeaningTable kind="rule" title={title} lines={lines} {...props} />
        {rules.dataUpdatedAt > 0 ? <DataAsOf value={new Date(rules.dataUpdatedAt)} /> : null}
      </QueryBody>
    </RecordSection>
  );
}

/* ---- delete ---- */

function RemoveDialog({
  target,
  onClose,
  fallbackFocus,
}: {
  target: { kind: Kind; id: string } | null;
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const kind = target?.kind ?? 'map';
  const queryClient = useQueryClient();
  const remove = useMeaningWrite<object, undefined>({
    kind,
    ...(target ? { id: target.id } : {}),
    send: deleteOne(kind, target?.id ?? ''),
    // somebody deleted it first: that is what was wanted, so it is done; the list is read again
    answers: (error) => {
      if (error.status !== 404) return false;
      void queryClient.invalidateQueries({ queryKey: [RESOURCE[kind]] });
      onClose();
      toast(alreadyDeleted());
      return true;
    },
  });
  const close = () => {
    remove.reset();
    onClose();
  };
  return (
    <ConfirmDialog
      open={target !== null}
      onClose={close}
      title={
        kind === 'map'
          ? t('ads.meaning.delete.map.title', 'Delete this meaning?')
          : t('ads.meaning.delete.rule.title', 'Delete this rule?')
      }
      description={
        kind === 'map'
          ? t(
              'ads.meaning.delete.map.description',
              'New {leads} no longer get this value set. {Leads} you already have keep their values.',
              { leads: leadsWord(), Leads: leadsTitle() },
            )
          : t(
              'ads.meaning.delete.rule.description',
              'New {leads} no longer use this rule. {Leads} you already have keep their source. A standard rule does not come back by itself.',
              { leads: leadsWord(), Leads: leadsTitle() },
            )
      }
      confirmLabel={
        kind === 'map'
          ? t('ads.meaning.delete.map.confirm', 'Delete meaning')
          : t('ads.meaning.delete.rule.confirm', 'Delete rule')
      }
      pendingLabel={t('ads.meaning.deleting', 'Deleting…')}
      destructive
      write={remove}
      fallbackFocus={fallbackFocus}
      onConfirm={() =>
        void remove.submit({}).then((done) => {
          if (done !== null) {
            onClose();
            toast(t('ads.meaning.deleted', 'Deleted.'));
          }
        })
      }
    />
  );
}

/* ---- the page ---- */

type Part = 'maps' | 'rules' | 'waiting';
/** `row` is the row as it was when the sheet opened: the sheet works from it, not from the live list */
type Target = {
  kind: Kind;
  id?: string;
  row?: MapRow | RuleRow;
  /** an add that starts from a waiting value */
  initial?: { urlName: string; pattern: string };
};

export function Component() {
  const values = useUrlValues();
  const maps = useMaps();
  const rules = useRules();
  const fields = useChoiceFields();
  const { may, waiting } = useMayChangeTracking();
  const { announce, region } = useAnnouncer();
  const [tab, setTab] = useState<Part>('maps');
  const [sheet, setSheet] = useState<Target | null>(null);
  const [fill, setFill] = useState<'button' | 'after' | null>(null);
  const [removing, setRemoving] = useState<{ kind: Kind; id: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const refused = values.error instanceof ApiError && isForbidden(values.error);
  const filling = useFillState(!refused);
  const quiet = usePreviewFill();
  // the count made quietly after a save, and whether the server refused it once (not asked again on this page)
  const [counted, setCounted] = useState<Preview | undefined>();
  const noFill = useRef(false);
  // what is open and which save is the latest, read when the quiet count comes back (not the closure of the save)
  const openNow = useRef({ sheet: false, removing: false, fill: false });
  const saves = useRef(0);
  const kindOfTab: Kind = tab === 'rules' ? 'rule' : 'map';

  // the sheet works from the row as it was when it opened, so a list read again behind it (a colleague's change) never
  // changes what is saved; if the row is deleted meanwhile, the sheet stays open with what was typed, and says so
  const live = sheet?.id
    ? sheet.kind === 'map'
      ? maps.data?.find((m) => m.id === sheet.id)
      : rules.data?.find((r) => r.id === sheet.id)
    : undefined;
  const listed = sheet?.kind === 'map' ? maps.status === 'success' : rules.status === 'success';
  const gone = sheet?.id !== undefined && listed && !live;

  openNow.current = { sheet: sheet !== null, removing: removing !== null, fill: fill !== null };
  const offerFill = async () => {
    if (noFill.current || filling.data?.state === 'running') return;
    const mine = ++saves.current;
    try {
      const count = await quiet.mutateAsync();
      // late: a newer save has its own count, or the person opened something else meanwhile; the answer is dropped
      const busy = openNow.current.sheet || openNow.current.removing || openNow.current.fill;
      if (count.would_fill > 0 && mine === saves.current && !busy) {
        setCounted(count);
        setFill('after');
      }
    } catch (error) {
      if (isRefusal(error)) noFill.current = true;
    }
  };

  const names = values.data ?? [];
  const add = (may || waiting) && !refused && (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          isDisabled={waiting}
          onPress={() => {
            setCounted(undefined);
            setFill('button');
          }}
        >
          {fillButton(filling.data?.state === 'running')}
        </Button>
        <Button isDisabled={waiting} onPress={() => setSheet({ kind: kindOfTab })}>
          <Icon icon={Plus} name="Plus" className="size-4" />
          {tab === 'rules'
            ? t('ads.meaning.add.rule', 'Add a rule')
            : t('ads.meaning.add.map', 'Add a meaning')}
        </Button>
      </div>
      {filling.data?.state === 'stopped' ? <p className={QUIET}>{stoppedLine()}</p> : null}
    </div>
  );
  const common: TabProps = {
    mayChange: may,
    waiting,
    headingRef: heading,
    announce,
    onEdit: (id) => {
      const kind = kindOfTab;
      const row = kind === 'map' ? maps.data?.find((m) => m.id === id) : rules.data?.find((r) => r.id === id);
      if (row) setSheet({ kind, id, row });
    },
    onDelete: (id) => setRemoving({ kind: kindOfTab, id }),
  };
  const form = sheet?.kind === 'rule' ? 'rule' : 'map';
  return (
    <SettingsPage title={pageTitle()} description={pageDescription()} {...(add ? { actions: add } : {})}>
      {region}
      {refused ? (
        <AdsProblem error={values.error} onRetry={() => void values.refetch()} />
      ) : (
        <Tabs
          selectedKey={tab}
          onSelectionChange={(k) => setTab(k === 'rules' ? 'rules' : k === 'waiting' ? 'waiting' : 'maps')}
        >
          <TabList aria-label={pageTitle()} className="w-fit max-w-full">
            <Tab id="maps">{t('ads.meaning.tab.maps', 'Meanings')}</Tab>
            <Tab id="rules">{sourceTitle()}</Tab>
            <Tab id="waiting">{waitingTab()}</Tab>
          </TabList>
          <TabPanel id="maps">
            <MapsTab {...common} />
          </TabPanel>
          <TabPanel id="rules">
            <RulesTab {...common} />
          </TabPanel>
          <TabPanel id="waiting">
            <WaitingTab
              headingRef={heading}
              mayChange={may}
              onGive={(urlName, pattern) => setSheet({ kind: 'map', initial: { urlName, pattern } })}
            />
          </TabPanel>
        </Tabs>
      )}
      <FormSheet
        open={sheet !== null}
        onClose={() => setSheet(null)}
        title={
          form === 'map'
            ? sheet?.row
              ? t('ads.meaning.edit.map.title', 'Edit meaning')
              : t('ads.meaning.add.map', 'Add a meaning')
            : sheet?.row
              ? t('ads.meaning.edit.rule.title', 'Edit rule')
              : t('ads.meaning.add.rule', 'Add a rule')
        }
        fields={4}
      >
        <MeaningForm
          key={sheet?.id ?? 'new'}
          kind={form}
          gone={gone}
          fieldsReady={fields.status === 'success'}
          {...(sheet?.row ? { row: sheet.row } : {})}
          {...(sheet?.initial ? { initial: sheet.initial } : {})}
          names={form === 'map' ? names.filter((n) => !n.click_id) : names}
          fields={fields.data ?? []}
          onClose={() => setSheet(null)}
          onSaved={(saved) => {
            toast(savedToast(saved.warnings));
            // a meaning is saved: count quietly, and offer the older leads only when some would get a value (a source rule
            // never reaches them; a refusal is remembered; an error says nothing, the button is still there)
            if (form === 'map') void offerFill();
          }}
        />
      </FormSheet>
      <FillDialog
        open={fill !== null}
        afterSave={fill === 'after'}
        {...(fill === 'after' && counted ? { initial: counted } : {})}
        onClose={() => setFill(null)}
        fallbackFocus={() => heading.current}
      />
      <RemoveDialog
        target={removing}
        onClose={() => setRemoving(null)}
        fallbackFocus={() => heading.current}
      />
    </SettingsPage>
  );
}
