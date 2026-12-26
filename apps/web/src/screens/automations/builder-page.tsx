// The builder page (M16-08d): head, start card, Setup tabs, and what goes with them. It holds the one copy of the automation
// that the person is editing, and every change goes through the model (model.ts), so ids are never reused and what the screen
// does not know is written back as it came.
//
// What it promises:
//  * Nothing typed is lost. The page is built once from the draft and only "Load the newest version" builds it again (the page
//    is keyed on `generation` in builder.tsx, never on the version); a rename, a pause or a refetch leaves what is on the screen.
//  * Every save and every publish sends the version it read (`If-Match`). A 412 or a 428 keeps what was typed and offers two
//    ways on: load the newest version (after asking, because it drops the changes here), or keep the work and save over it.
//  * A value that was typed and does not read stays as typed and keeps the page from saving, with a sentence beside it.
//  * Leaving with changes that are not saved asks first (shared hook, lib/use-leave-guard.ts), and the guard goes away with the
//    session.
//  * The server's check (POST /v1/workflow-checks) is asked a moment after the person stops typing; its mistakes and warnings
//    stand at their Setup and row. A warning never stops a save or a publish.
//  * The page never writes a typed value, a title or a path anywhere but into the request to the API.
import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, etagOf } from '@/api/client';
import { ApiError, problemMessage } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useSession } from '@/api/session';
import { useAnnouncer } from '@/components/patterns/announcer';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { useLeaveGuard } from '@/lib/use-leave-guard';
import { FormSheet, SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { SettingsPage } from '../settings/frame';
import { type ConflictKind, ConflictNotice, MistakeList, Notice, Question, StartCard } from './builder-parts';
import {
  type Catalogue,
  checkDefinition,
  type DraftInput,
  publishWorkflow,
  putDraft,
  ROOT,
  useKeyedSend,
  type Workflow,
} from './data';
import { EntryProvider, rowOfName } from './entry';
import { choiceLabelOf, fieldLabelOf, type Lookups, retiredIds } from './lookups';
import {
  addRow,
  addSetup,
  addStepDroppingPlaceholder,
  canRemoveSetup,
  conditionFieldsFor,
  copySetup,
  type EditorDoc,
  type EditorStep,
  idsOfDefinition,
  limitReason,
  mayTakeFirstId,
  misfitProblems,
  moveRow,
  moveSetup,
  neighbourOf,
  newAction,
  newFieldCondition,
  newHoursCondition,
  newTagCondition,
  newVisitCondition,
  newWait,
  newWaitForEvent,
  newWaitUntil,
  removeRow,
  removeSetup,
  renameSetup,
  replaceRow,
  restoreRow,
  type Section,
  setMode,
  setupHasContent,
  warningsOf,
  writeDefinition,
} from './model';
import { buildNotes, type CheckIn, entryProblems, idsOnPage, missingOf, withTried } from './notes';
import { PublishDialog } from './publish-dialog';
import { RefreshFailed } from './refresh-failed';
import { RowNotes } from './row-card';
import { statusLine } from './run-words';
import { type AddConditionKind, type AddStepKind, type SetupOps, SetupPanel } from './setup-panel';
import { SetupTabs, type TabInfo } from './setup-tabs';
import { anchorOptions } from './step-card';
import type { TriedState } from './try-panel';
import type { SummaryNames } from './words';
import {
  announce,
  copyTitleWords,
  entryWords,
  limitWords,
  refusalWords,
  renameRefusalWords,
  rowPhrase,
  setupsHelp,
} from './words';

// the panel of "Try it" is its own chunk: it is read only when a builder is opened, and a person who never tries never pays for it
const TryPanel = lazy(() => import('./try-panel.tsx'));

type TryInput = components['schemas']['WorkflowTryInput'];

const MANY = 4;
const CHECK_AFTER_MS = 1200;

export interface BuilderPageProps {
  workflow: Workflow;
  headingRef: React.Ref<HTMLHeadingElement>;
  trigger: string;
  allowChained: boolean;
  /** the version this page read; null when none could be read */
  initialEtag: string | null;
  /** why nothing can be changed here, or null when it can */
  readOnlyReason: 'archived' | null;
  lookups: Lookups;
  /** the version of the draft as the server has it now (read straight from the API, without touching what is on the page) */
  readEtag: () => Promise<string | null>;
  /** read the draft again and start over from it: what is on the page is dropped */
  reload: () => Promise<boolean>;
  catalogue: Catalogue | undefined;
  /** a later read of a list failed: the page is kept and says so quietly */
  refreshFailed?: boolean;
  onRetryRefresh?: () => void;
  /** the read of the draft is the one that failed: "Try again" goes through "Load the newest version" */
  draftReadFailed?: boolean;
  /** the buttons for pause, resume and archive */
  stateActions: React.ReactNode;
  /** the draft as the model reads it: the one copy this page edits */
  initialDoc: EditorDoc;
  /** the sections that come after the builder (versions, runs) */
  children?: React.ReactNode;
}

/** The row that was just removed, kept for "Undo" until the next change. */
interface Removed {
  setupId: string;
  section: Section;
  row: EditorStep;
  at: number;
}

export function BuilderPage(props: BuilderPageProps) {
  const { workflow, lookups, readOnlyReason } = props;
  const readOnly = readOnlyReason !== null;
  const queryClient = useQueryClient();
  const session = useSession();
  const [doc, setDoc] = useState<EditorDoc>(props.initialDoc);
  const [baseline, setBaseline] = useState(() => JSON.stringify(writeDefinition(props.initialDoc)));
  const [etag, setEtag] = useState<string | null>(props.initialEtag);
  const [selected, setSelected] = useState(props.initialDoc.setups[0]?.id ?? '');
  // what was on the page at the last try to save or publish: only that can be called a mistake of the person's
  const [triedIds, setTriedIds] = useState<ReadonlySet<string>>(new Set());
  const [knownIds, setKnownIds] = useState<ReadonlySet<string>>(() => idsOnPage(props.initialDoc));
  const [attempts, setAttempts] = useState(0);
  const [badEntries, setBadEntries] = useState<ReadonlySet<string>>(new Set());
  const [conflict, setConflict] = useState<ConflictKind | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [barNote, setBarNote] = useState<string | null>(null);
  const [check, setCheck] = useState<CheckIn | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishBusy, setPublishBusy] = useState(false);
  const [publishMessage, setPublishMessage] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [asking, setAsking] = useState<null | 'load' | 'keep' | { remove: string }>(null);
  const [loading, setLoading] = useState(false);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [lastTouched, setLastTouched] = useState<string | null>(null);
  const [removed, setRemoved] = useState<Removed | null>(null);
  // the answer of the last try (M16-08e), with the automation as it was then; it is only shown while the page is still that
  const [tried, setTried] = useState<TriedState | null>(null);
  const { announce: say, region } = useAnnouncer();
  const mistakesRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const saveSend = useKeyedSend();
  const checkSend = useKeyedSend();
  const publishSend = useKeyedSend();
  // the ids a published version has had: a Setup back to the only one takes `setup_1` again unless it was published
  const liveDefinition = workflow.definition;
  const publishedIds = useMemo(() => new Set(idsOfDefinition(liveDefinition)), [liveDefinition]);

  const env = useMemo(() => ({ limits: lookups.limits }), [lookups.limits]);
  const rowIds = useMemo(() => idsOnPage(doc), [doc]);
  const json = useMemo(() => JSON.stringify(writeDefinition(doc)), [doc]);
  const dirty = json !== baseline;
  // text that cannot be read yet is typed work too: the bar, the leave guard and "Load the newest version" count it as not saved
  const unsaved = dirty || badEntries.size > 0;
  const body: DraftInput = useMemo(
    () => ({
      trigger_event: props.trigger,
      definition: writeDefinition(doc) as DraftInput['definition'],
      allow_chained: props.allowChained,
    }),
    [doc, props.trigger, props.allowChained],
  );
  // the guard goes with the session: when it ends, the page is emptied and nothing is asked
  const guard = useLeaveGuard(unsaved && session !== null);
  // the save bar sticks to the bottom of the scrolling page: what takes the focus is never left under it
  // biome-ignore lint/correctness/useExhaustiveDependencies: the bar is there or not with `readOnly`
  useEffect(() => {
    const bar = document.querySelector<HTMLElement>('[data-save-bar]');
    const main = bar?.closest('main');
    if (!bar || !main) return;
    const set = () => {
      main.style.scrollPaddingBottom = `${bar.offsetHeight + 16}px`;
    };
    set();
    const watch = new ResizeObserver(set);
    watch.observe(bar);
    return () => {
      watch.disconnect();
      main.style.scrollPaddingBottom = '';
    };
  }, [readOnly]);

  /* ---- what the person sees about it ---- */
  const badRows = useMemo(() => new Set([...badEntries].map(rowOfName)), [badEntries]);
  const missing = useMemo(
    () => [
      ...entryProblems(doc, badRows),
      ...missingOf(doc),
      ...misfitProblems(doc, lookups.entity, lookups.catalogue ?? { actions: [] }, lookups.conditionFields),
    ],
    [doc, lookups, badRows],
  );
  const localWarnings = useMemo(
    () =>
      warningsOf(doc, {
        fields: lookups.conditionFields,
        retiredIds: retiredIds(lookups.choices),
        entity: lookups.entity,
        trigger: lookups.trigger,
      }),
    [doc, lookups.conditionFields, lookups.choices, lookups.entity, lookups.trigger],
  );
  const notes = useMemo(
    () => buildNotes(doc, { missing, tried: triedIds, known: knownIds, check, warnings: localWarnings }),
    [doc, missing, triedIds, knownIds, check, localWarnings],
  );
  const names: SummaryNames = useMemo(
    () => ({
      fieldLabel: (id) => fieldLabelOf(lookups, id),
      optionLabel: (field, id) => choiceLabelOf(lookups, field, id),
      tagLabel: (id) => lookups.tags.find((g) => g.id === id)?.label,
      fields: lookups.conditionFields,
    }),
    [lookups],
  );

  // what the last try found, while the page is still the one it was asked about
  const triedHere = tried && tried.json === json ? tried.notes : null;
  const shownNotes = useMemo(() => withTried(notes, triedHere), [notes, triedHere]);

  /* ---- the server's check, a moment after typing stops ---- */
  const latest = useRef({ json, body });
  latest.current = { json, body };
  const checked = useRef<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const runCheck = useCallback(async (): Promise<CheckIn | null> => {
    let result: CheckIn | null = null;
    // asked again while the page moved on, so the last answer is about what is on the page now
    for (let round = 0; round < 3; round += 1) {
      const asked = latest.current;
      const sent = await checkSend.send(asked.body, (key) => checkDefinition(workflow.id, asked.body, key));
      if (!sent || !alive.current) return result;
      if (sent.ok) {
        result = sent.value;
        checked.current = asked.json;
        setCheck(sent.value);
        setCheckFailed(false);
      } else {
        // said quietly, and asked again after the next change
        setCheckFailed(true);
        return result;
      }
      if (latest.current.json === asked.json) return result;
    }
    return result;
  }, [checkSend.send, workflow.id]);
  useEffect(() => {
    if (readOnly || checked.current === json) return;
    const timer = setTimeout(() => void runCheck(), CHECK_AFTER_MS);
    return () => clearTimeout(timer);
  }, [json, readOnly, runCheck]);

  /* ---- changing the automation ---- */
  // anything but a removal puts the removed row beyond "Undo": its place may be gone
  const change = useCallback((fn: (d: EditorDoc) => EditorDoc) => {
    setRemoved(null);
    setBarNote(null);
    setDoc((d) => fn(d));
  }, []);
  /** Moves the focus once the page has drawn (twice a frame), and `after` ms later when a menu or dialog gives focus back first. */
  const focusLater = (selector: string, after = 0) => {
    const go = () =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus()),
      );
    if (after > 0) setTimeout(go, after);
    else go();
  };
  const isOpen = (rowId: string, rows: readonly EditorStep[]) =>
    toggled[rowId] ?? (rows.length <= MANY || rowId === lastTouched);
  const toggle = (rowId: string, open: boolean) => setToggled((m) => ({ ...m, [rowId]: open }));
  const touch = (rowId: string) => {
    setLastTouched(rowId);
    setToggled((m) => ({ ...m, [rowId]: true }));
  };
  const header = (rowId: string) => `#row-${rowId} button[aria-expanded]`;

  const newCondition = (d: EditorDoc, kind: AddConditionKind): EditorStep | null => {
    if (kind === 'field') {
      const first = conditionFieldsFor(lookups.conditionFields, lookups.entity)[0];
      return first ? newFieldCondition(d, first) : null;
    }
    if (kind === 'business_hours') return newHoursCondition(d);
    if (kind === 'contact_tag') return newTagCondition(d);
    return newVisitCondition(d);
  };

  const opsFor = (setupId: string): SetupOps => ({
    rename: (title) => change((d) => renameSetup(d, setupId, title, env)),
    setMode: (mode) => change((d) => setMode(d, setupId, mode)),
    addCondition: (kind: AddConditionKind) => {
      const row = newCondition(doc, kind);
      if (!row) return;
      change((d) => addRow(d, setupId, 'conditions', row, env));
      touch(row.id);
      say(t('builder.announce.conditionAdded', 'Condition added.'));
      focusLater(`#body-${row.id} button, #body-${row.id} input`, 120);
    },
    addStep: (kind: AddStepKind) => {
      let row: EditorStep | null;
      if (kind.kind === 'action')
        row = newAction(doc, kind.action, undefined, { entity: lookups.entity, trigger: lookups.trigger });
      else if (kind.kind === 'wait') row = newWait(doc);
      else if (kind.kind === 'wait_anchor') row = newWaitUntil(doc, anchorOptions(lookups)[0]?.id ?? '');
      // "Continue only if ...": a condition between steps, as the old editor had it
      else if (kind.kind === 'condition') row = newCondition(doc, kind.condition);
      else row = newWaitForEvent(doc, '');
      if (!row) return;
      const added = row;
      // the first step of an empty automation takes the placeholder wait out; "Undo" puts it back
      const made = addStepDroppingPlaceholder(doc, setupId, added, env);
      change(() => made.doc);
      if (made.dropped) setRemoved({ setupId, section: 'steps', ...made.dropped });
      touch(added.id);
      say(t('builder.announce.stepAdded', 'Step added.'));
      focusLater(`#body-${added.id} button, #body-${added.id} input`, 120);
    },
    change: (section: Section, row: EditorStep) => change((d) => replaceRow(d, setupId, section, row)),
    moveRow: (section: Section, rowId: string, delta: -1 | 1) => {
      const setup = doc.setups.find((s) => s.id === setupId);
      const at = setup?.[section].findIndex((r) => r.id === rowId) ?? -1;
      const total = setup?.[section].length ?? 0;
      change((d) => moveRow(d, setupId, section, rowId, delta));
      say(announce.rowMoved(at + delta + 1, total));
      focusLater(
        `[data-move="${delta < 0 ? 'up' : 'down'}-${rowId}"]:not([disabled]), [data-move="${delta < 0 ? 'down' : 'up'}-${rowId}"]`,
      );
    },
    removeRow: (section: Section, rowId: string) => {
      const list = doc.setups.find((s) => s.id === setupId)?.[section] ?? [];
      const at = list.findIndex((r) => r.id === rowId);
      const gone = list[at];
      if (!gone) return;
      const next = list[at + 1]?.id ?? list[at - 1]?.id;
      change((d) => removeRow(d, setupId, section, rowId));
      setRemoved({ setupId, section, row: gone, at });
      say(announce.rowRemoved());
      // the focus goes to the head of the next row, never to its remove button: Enter twice must not remove two
      focusLater(next ? header(next) : section === 'steps' ? '[data-add-step]' : '[data-add-condition]');
    },
    copy: () => {
      const source = doc.setups.find((s) => s.id === setupId);
      const next = copySetup(doc, setupId, env, copyTitleWords(source?.title ?? ''));
      if (next === doc) return;
      change(() => next);
      const copy = next.setups[next.setups.findIndex((s) => s.id === setupId) + 1];
      if (copy) setSelected(copy.id);
      say(announce.copied(next.setups.findIndex((s) => s.id === copy?.id) + 1));
      // the menu gives the focus back to its button as it closes; the new tab takes it after that
      focusLater('[role="tab"][aria-selected="true"]', 150);
    },
    moveSetup: (delta) => {
      change((d) => moveSetup(d, setupId, delta));
      const at = doc.setups.findIndex((s) => s.id === setupId);
      say(announce.moved(at + delta + 1, doc.setups.length));
    },
    remove: () => {
      const s = doc.setups.find((x) => x.id === setupId);
      if (s && setupHasContent(s)) setAsking({ remove: setupId });
      else removeNow(setupId);
    },
  });

  const undoRemoval = () => {
    if (!removed) return;
    const back = removed;
    change((d) => restoreRow(d, back.setupId, back.section, back.row, back.at, env));
    setRemoved(null);
    say(t('builder.announce.restored', 'Put back.'));
    focusLater(header(back.row.id));
  };

  const removeNow = (setupId: string) => {
    // never renamed to an id an earlier version dropped: the server refuses a Setup id that comes back
    const next = removeSetup(
      doc,
      setupId,
      mayTakeFirstId(workflow.version, publishedIds) ? publishedIds : undefined,
    );
    if (next === doc) return;
    const to = neighbourOf(doc, next, setupId);
    change(() => next);
    setSelected(next.setups.find((s) => s.id === to)?.id ?? next.setups[0]?.id ?? '');
    say(announce.removed(doc.setups.findIndex((s) => s.id === setupId) + 1));
    focusLater(to ? '[role="tab"][aria-selected="true"]' : '[data-add-setup]', 150);
  };

  const addNew = () => {
    const next = addSetup(doc, env);
    if (next === doc) return;
    change(() => next);
    const added = next.setups[next.setups.length - 1];
    if (added) setSelected(added.id);
    say(announce.added(next.setups.length));
    focusLater('[role="tab"][aria-selected="true"]');
  };

  const goTo = (where: { setupId: string | null; rowId: string | null }) => {
    if (where.setupId === null) return;
    setSelected(where.setupId);
    if (where.rowId) toggle(where.rowId, true);
    // a Setup without a row ("Show this Setup" of a try): its tab is brought into view, takes the focus and the move is said
    if (!where.rowId) {
      const at = doc.setups.findIndex((x) => x.id === where.setupId) + 1;
      say(t('builder.announce.showing', 'Showing Setup {n}.', { n: at }));
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const tab = document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
          tab?.scrollIntoView({ block: 'start', inline: 'nearest' });
          tab?.focus({ preventScroll: true });
        }),
      );
      return;
    }
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const row = where.rowId ? document.getElementById(`row-${where.rowId}`) : null;
        row?.scrollIntoView({ block: 'center' });
        (
          row?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
          row?.querySelector<HTMLElement>('button, input')
        )?.focus();
      }),
    );
  };

  /* ---- saving ---- */
  const afterWrite = () => {
    void queryClient.invalidateQueries({ queryKey: [ROOT, 'list'] });
    void queryClient.invalidateQueries({ queryKey: [ROOT, 'workflow', workflow.id] });
  };

  /**
   * The first part of a save or a publish: what was typed and does not read, and what is missing, stop it here, with the mistakes
   * said once. Nothing is sent. What was on the page now counts as tried, so a row added later is not called a mistake.
   */
  const attempt = (): boolean => {
    setTriedIds(idsOnPage(doc));
    setKnownIds(idsOnPage(doc));
    setAttempts((n) => n + 1);
    setSaveMessage(null);
    setBarNote(null);
    if (badEntries.size > 0) {
      setSaveMessage(entryWords.stillTyped());
      // the field that says so; when its row is folded, the list of what is not complete
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          (
            document.querySelector<HTMLElement>('[aria-invalid="true"]') ??
            document.querySelector<HTMLElement>('[data-mistakes] h2')
          )?.focus(),
        ),
      );
      return false;
    }
    if (missing.length > 0) {
      say(announce.mistakes(missing.length));
      focusLater('[data-mistakes] h2');
      return false;
    }
    return true;
  };

  /** Sends the draft with the version the page read. A 412 or a 428 is shown as the notice; nothing is dropped. */
  const send = async (ifMatch: string | null): Promise<boolean> => {
    const sent = await saveSend.send(body, (key) => putDraft(workflow.id, body, key, ifMatch));
    if (!sent) return false;
    if (sent.ok) {
      setBaseline(json);
      setTriedIds(new Set());
      setConflict(null);
      // the answer carries the version; if it does not, the page cannot say which version it is on, and says so
      setEtag(sent.value.etag);
      if (sent.value.etag === null) setConflict('required');
      afterWrite();
      toast(t('builder.saved', 'Draft saved'));
      say(t('builder.saved', 'Draft saved'));
      return true;
    }
    const error = sent.error;
    if (error instanceof ApiError && (error.status === 412 || error.status === 428)) {
      setConflict(error.status === 412 ? 'stale' : 'required');
    } else if (error instanceof ApiError && (error.status === 400 || error.status === 422)) {
      // the check names every mistake at its Setup and row; the save names only the first
      const result = await runCheck();
      if (!result || result.errors.length === 0)
        setSaveMessage(
          error.fieldErrors.length > 0
            ? error.fieldErrors.map((f) => refusalWords(f.field, f.code)).join(' ')
            : problemMessage(error),
        );
      else say(announce.mistakes(result.errors.length));
      focusLater('[data-mistakes] h2');
    } else {
      setSaveMessage(
        error instanceof ApiError
          ? problemMessage(error)
          : t(
              'form.offline',
              'We could not reach the server. Check your connection and press the button again.',
            ),
      );
    }
    return false;
  };

  const save = async (ifMatch: string | null = etag): Promise<boolean> => {
    if (!attempt()) return false;
    if (!dirty && workflow.has_draft) {
      setBarNote(
        t('builder.nothingToSave', 'Nothing to save: the draft is the same as what is on this page.'),
      );
      return false;
    }
    return send(ifMatch);
  };

  const keepMine = async () => {
    setAsking(null);
    // sends what is on the page over the newest version, even when it equals the last save (a publish that was refused as
    // stale leaves the page "saved" and the version behind it newer)
    if (!attempt()) return;
    let fresh: string | null;
    try {
      fresh = await props.readEtag();
    } catch {
      setSaveMessage(
        t('form.offline', 'We could not reach the server. Check your connection and press the button again.'),
      );
      return;
    }
    await send(fresh);
  };
  const loadNewest = async () => {
    setAsking(null);
    setLoading(true);
    try {
      if (!(await props.reload()))
        setBarNote(
          t('builder.loadFailed', 'The newest version could not be loaded. What is on this page is kept.'),
        );
    } finally {
      setLoading(false);
    }
  };

  // the page cannot be changed from the moment Publish is pressed until the question is answered: what is published is what
  // was saved and checked
  const canPublish = !readOnly && (workflow.has_draft || dirty || workflow.version === 0);
  const publish = async () => {
    if (!canPublish) {
      setBarNote(
        t('builder.alreadyLive', 'This version is already live. Change something first to publish again.'),
      );
      return;
    }
    if (!attempt()) return;
    // a publish needs the version the page was read at: without one it cannot say what it replaces, so nothing is sent
    if (etag === null) {
      setConflict('required');
      return;
    }
    setPublishBusy(true);
    setPublishMessage(null);
    say(t('builder.publish.working', 'Saving and checking before it goes live'));
    if (dirty || !workflow.has_draft) {
      const saved = await send(etag);
      if (!saved) {
        setPublishBusy(false);
        return;
      }
    }
    await runCheck();
    setPublishing(true);
  };
  const closePublish = () => {
    setPublishing(false);
    setPublishBusy(false);
    setPublishMessage(null);
  };
  const confirmPublish = async (cancelInFlight: boolean) => {
    setPublishMessage(null);
    // without a known version nothing is sent: the page says it cannot tell which version it is on
    if (etag === null) {
      closePublish();
      setConflict('required');
      return;
    }
    // the version on the screen goes with it: somebody saving in between makes the server answer 412 and nothing goes live
    const sent = await publishSend.send({ cancel_in_flight: cancelInFlight, etag }, (key) =>
      publishWorkflow(workflow.id, { cancel_in_flight: cancelInFlight }, key, etag),
    );
    if (!sent) return;
    if (sent.ok) {
      closePublish();
      setEtag(sent.value.etag);
      if (sent.value.etag === null) setConflict('required');
      afterWrite();
      toast(t('automations.publish.done', 'Automation published'));
      say(t('automations.publish.done', 'Automation published'));
      return;
    }
    const error = sent.error;
    if (error instanceof ApiError && (error.status === 412 || error.status === 428)) {
      closePublish();
      setConflict(error.status === 412 ? 'stale' : 'required');
    } else
      setPublishMessage(
        error instanceof ApiError
          ? problemMessage(error)
          : t(
              'form.offline',
              'We could not reach the server. Check your connection and press the button again.',
            ),
      );
  };

  /* ---- rename ---- */
  // a rename changes the name and the version of the automation, never the draft on the screen: only the version is taken
  const rename = useWrite<{ name: string }, unknown>({
    resource: ROOT,
    recordId: workflow.id,
    etag,
    place: (field) => (field === 'name' ? 'name' : null),
    fieldWords: (_field, code) => renameRefusalWords(code),
    send: async (value, h) => {
      const result = await api().PATCH('/v1/workflows/{id}', {
        params: {
          path: { id: workflow.id },
          header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
        },
        body: value,
      });
      if (result.response.ok) {
        // the version comes from the answer only; with none, the page cannot say which version it is on
        const next = etagOf(result.response);
        setEtag(next);
        if (next === null) setConflict('required');
      }
      return result;
    },
  });
  const [newName, setNewName] = useState(workflow.name);
  // a name typed for a rename that was refused as stale, offered again at the next rename
  const [lostName, setLostName] = useState<string | null>(null);

  /* ---- the page ---- */
  const tabs: TabInfo[] = doc.setups.map((s) => ({
    id: s.id,
    title: s.title,
    mistake: notes.mistakeSetups.has(s.id),
  }));
  const description = describe(workflow, unsaved);
  const limitMessage = limitReason(doc, lookups.limits, { add: 'setup' });
  const removing = typeof asking === 'object' && asking !== null ? asking.remove : null;
  const busy = saveSend.pending || publishBusy;
  return (
    <SettingsPage
      title={workflow.name}
      description={description}
      headingRef={props.headingRef}
      actions={
        <>
          {/* while a publish is being sent and checked, the buttons of the head wait too */}
          <div className="contents" {...(busy ? { inert: true } : {})}>
            {readOnly ? null : (
              <Button
                variant="outline"
                onPress={() => {
                  setNewName(lostName ?? workflow.name);
                  setLostName(null);
                  rename.reset();
                  setRenaming(true);
                }}
              >
                {t('builder.rename', 'Rename')}
              </Button>
            )}
            {props.stateActions}
          </div>
        </>
      }
    >
      {region}
      {props.refreshFailed && props.onRetryRefresh ? (
        <RefreshFailed
          onRetry={() => {
            props.onRetryRefresh?.();
            if (props.draftReadFailed) {
              if (unsaved) setAsking('load');
              else void loadNewest();
            }
          }}
        />
      ) : null}
      {readOnly ? (
        <Notice state="read-only">
          {t('builder.readOnly.archived', 'This automation is archived, so nothing can be changed.')}
        </Notice>
      ) : null}
      {/* while Publish saves, checks and asks, the page below cannot be changed */}
      <div
        className="flex min-w-0 flex-col gap-4"
        {...(publishBusy ? { inert: true } : {})}
        data-publishing={publishBusy ? '' : undefined}
      >
        {conflict ? (
          <ConflictNotice
            kind={conflict}
            busy={loading || busy}
            onLoad={() => (unsaved ? setAsking('load') : void loadNewest())}
            onKeep={() => setAsking('keep')}
          />
        ) : null}
        {saveMessage ? (
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {saveMessage}
          </p>
        ) : null}
        {notes.publishRefusals.length > 0 && !readOnly ? (
          <ul className="flex flex-col gap-1 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {notes.publishRefusals.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        ) : null}
        <MistakeList items={notes.listed} onGo={goTo} headingRef={mistakesRef} />
        <RowNotes notes={notes.top} />
        {checkFailed && !readOnly ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]" data-check-failed="">
            {t(
              'builder.checkFailed',
              'The automatic check could not run. It runs again after your next change.',
            )}
          </p>
        ) : null}
        <StartCard
          doc={doc}
          trigger={props.trigger}
          allowChained={props.allowChained}
          lookups={lookups}
          readOnly={readOnly}
          onChange={(next) => change(() => next)}
        />
        <Suspense fallback={<Skeleton aria-hidden="true" className="h-24 w-full" />}>
          <TryPanel
            workflowId={workflow.id}
            leads={(lookups.entity ?? props.trigger.split('.')[0]) === 'inquiry'}
            setups={doc.setups.map((s) => ({ id: s.id, title: s.title }))}
            json={json}
            definition={() => writeDefinition(doc) as TryInput['definition']}
            beforeTry={attempt}
            onRefused={async () => {
              const result = await runCheck();
              const marked = (result?.errors.length ?? 0) > 0;
              if (result && marked) {
                say(announce.mistakes(result.errors.length));
                focusLater('[data-mistakes] h2');
              }
              return marked;
            }}
            tried={tried}
            doc={doc}
            names={names}
            announce={say}
            onTried={setTried}
            onShow={(setupId) => goTo({ setupId, rowId: null })}
          />
        </Suspense>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{setupsHelp()}</p>
        <EntryProvider attempts={attempts} rowIds={rowIds} onChange={setBadEntries}>
          <SetupTabs
            setups={tabs}
            selected={doc.setups.some((s) => s.id === selected) ? selected : (doc.setups[0]?.id ?? '')}
            onSelect={setSelected}
            onAdd={addNew}
            limitMessage={limitMessage ? limitWords(limitMessage, lookups.limits) : null}
            readOnly={readOnly}
            renderPanel={(id) => {
              const setup = doc.setups.find((s) => s.id === id);
              if (!setup) return null;
              return (
                <SetupPanel
                  setup={setup}
                  position={doc.setups.findIndex((s) => s.id === id) + 1}
                  total={doc.setups.length}
                  doc={doc}
                  lookups={lookups}
                  names={names}
                  notes={shownNotes}
                  readOnly={readOnly}
                  ops={opsFor(id)}
                  isOpen={isOpen}
                  toggle={toggle}
                  titleInputId={`${titleId}-${id}`}
                  canRemove={canRemoveSetup(doc)}
                />
              );
            }}
          />
        </EntryProvider>
      </div>
      {readOnly ? null : (
        <div
          data-save-bar=""
          className="sticky bottom-0 z-10 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] px-4 py-3 shadow-[var(--shadow-float)]"
        >
          <div className="min-w-0 flex-1 basis-56">
            <p className="font-medium text-[var(--color-ink)]">
              {unsaved
                ? t('builder.bar.unsaved', 'Your changes are not saved')
                : t('builder.bar.saved', 'Everything is saved')}
            </p>
            {removed ? (
              <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t('builder.removed.line', 'Removed: {what}.', {
                  what: rowPhrase(removed.row, names),
                })}{' '}
                <button
                  type="button"
                  data-undo=""
                  onClick={undoRemoval}
                  className="rounded-[var(--radius-control)] font-medium text-[var(--color-accent)] underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
                >
                  {t('builder.removed.undo', 'Undo')}
                </button>
              </p>
            ) : null}
            <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {barNote}
            </p>
          </div>
          <Button variant="outline" isPending={saveSend.pending && !publishBusy} onPress={() => void save()}>
            {t('builder.saveDraft', 'Save draft')}
          </Button>
          <Button isPending={publishBusy} onPress={() => void publish()}>
            {t('builder.publish', 'Publish and turn on')}
          </Button>
        </div>
      )}
      {props.children}

      <FormSheet
        open={renaming}
        onClose={() => setRenaming(false)}
        title={t('builder.rename.title', 'Rename this automation')}
        description={t('builder.rename.description', 'The name is for staff only.')}
      >
        <SheetForm
          write={rename}
          submitLabel={t('builder.rename.submit', 'Rename')}
          pendingLabel={t('builder.rename.pending', 'Renaming')}
          onSubmit={() =>
            void rename.submit({ name: newName.trim() }).then((done) => {
              if (done !== null) {
                setRenaming(false);
                toast(t('builder.rename.done', 'Name changed'));
              }
            })
          }
          onCancel={() => setRenaming(false)}
          onReload={() => {
            // a stale rename takes no version: the version is only ever taken with its content, so the page shows its own notice
            // ("Load the newest version" / "Keep my work") and the name that was typed is offered again at the next rename
            setLostName(newName);
            setRenaming(false);
            setConflict('stale');
            toast(
              t(
                'builder.rename.notSaved',
                'The new name was not saved. It is offered again when you rename.',
              ),
            );
          }}
        >
          <FormField
            name="name"
            label={t('builder.rename.field', 'Name')}
            value={newName}
            onChange={setNewName}
            validationBehavior="aria"
          >
            <Input autoFocus />
          </FormField>
        </SheetForm>
      </FormSheet>

      <PublishDialog
        workflow={workflow}
        doc={doc}
        catalogue={props.catalogue}
        open={publishing}
        onClose={closePublish}
        refusals={notes.publishRefusals}
        changed={dirty}
        pending={publishSend.pending}
        message={publishMessage}
        onConfirm={(cancelInFlight) => void confirmPublish(cancelInFlight)}
      />
      <Question
        open={guard.blocked}
        onClose={guard.stay}
        title={t('builder.leave.title', 'Leave without saving?')}
        description={t('builder.leave.description', 'Your changes are not saved.')}
        confirmLabel={t('builder.leave.confirm', 'Leave')}
        cancelLabel={t('builder.leave.stay', 'Stay')}
        onConfirm={guard.leave}
      />
      <Question
        open={asking === 'keep'}
        onClose={() => setAsking(null)}
        title={t('builder.keep.title', 'Save over the other changes?')}
        description={t(
          'builder.keep.description',
          'What someone else saved is replaced by this page, and cannot be brought back.',
        )}
        confirmLabel={t('builder.keep.confirm', 'Save over it')}
        pendingLabel={t('builder.keep.pending', 'Saving')}
        pending={saveSend.pending}
        onConfirm={() => void keepMine()}
      />
      <Question
        open={asking === 'load'}
        onClose={() => setAsking(null)}
        title={t('builder.load.title', 'Load the newest version?')}
        description={t('builder.load.description', 'The changes you made on this page are dropped.')}
        confirmLabel={t('builder.load.confirm', 'Load it')}
        pendingLabel={t('builder.load.pending', 'Loading')}
        pending={loading}
        onConfirm={() => void loadNewest()}
      />
      <Question
        open={removing !== null}
        onClose={() => setAsking(null)}
        title={t('builder.removeSetup.title', 'Remove this Setup?')}
        description={t(
          'builder.removeSetup.description',
          'Its conditions and steps go with it. Save the draft to keep the change.',
        )}
        confirmLabel={t('builder.removeSetup.confirm', 'Remove Setup')}
        onConfirm={() => {
          if (removing) removeNow(removing);
          setAsking(null);
        }}
      />
    </SettingsPage>
  );
}

/** The line under the name: the state in words, and for an automation that runs, that changes wait for a publish. */
function describe(w: Workflow, dirty: boolean): string {
  const base =
    w.version === 0 && w.status !== 'archived'
      ? t('builder.state.draft', 'Draft. It does not run yet.')
      : w.status === 'active' && w.has_draft
        ? t(
            'builder.state.activeDraft',
            'Version {version} is running. Your changes run after you publish.',
            {
              version: w.version,
            },
          )
        : statusLine(w);
  return dirty ? `${base} ${t('builder.state.unsaved', 'Your changes are not saved.')}` : base;
}
