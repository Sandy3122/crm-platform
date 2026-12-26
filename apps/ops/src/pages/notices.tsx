// Notices (M17-22, PADR-102): our team tells businesses about planned work or a new feature. A notice is plain text with a
// start and an end, for every business, some plans, some countries or chosen businesses; it shows as a banner in their CRM
// and, if asked, goes once by e-mail to their admins. Owner and support. The count of businesses a notice reaches is shown
// before it is saved. Titles and texts travel in request bodies only, never in the address, the page title or storage.
// Focus: into the form when it opens, to the first wrong field or the error after a failed save, to the result after a
// save, and back to the button that opened the form on Cancel.

import { type BusinessOptions, type BusinessRow, businesses } from '@ops/api/businesses';
import { OpsError } from '@ops/api/client';
import { type Notice, notices } from '@ops/api/notices';
import { LabelledSelect, useFocusFirstError, useFocusOnFailure } from '@ops/components/business-form-parts';
import { PageStates } from '@ops/components/page-states';
import { NO_FILTERS } from '@ops/lib/business-filters';
import { countryName, planWord } from '@ops/lib/business-words';
import { useLocale } from '@ops/lib/display';
import {
  audienceOf,
  checkNotice,
  draftOf,
  emptyDraft,
  type NoticeDraft,
  noticeBody,
  TEXT_MAX,
  TITLE_MAX,
  zoneName,
} from '@ops/lib/notice-form';
import {
  audienceWords,
  noticeFieldWord,
  noticeProblemWords,
  noticeReasons,
  noticeStateTone,
  noticeStateWord,
  noticeTimeWord,
} from '@ops/lib/notice-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { CircleAlert, Megaphone } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { FieldError } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { SelectItem } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';

type Load = { kind: 'loading' } | { kind: 'error'; words: string } | { kind: 'ready'; items: Notice[] };
type Editing = null | { mode: 'new' } | { mode: 'edit'; notice: Notice };

const shortId = (id: string) => `…${id.slice(-8)}`;
const PANEL = 'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]';

export default function NoticesPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const allowed = canOpen(me?.role, 'notices');
  useTitle(t('ops.menu.notices', 'Notices'));
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<Editing>(null);
  const [result, setResult] = useState<{ text: string; n: number } | null>(null);
  const resultRef = useRef<HTMLParagraphElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const returnFocus = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt reloads
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    setLoad((was) => (was.kind === 'ready' ? was : { kind: 'loading' }));
    notices.list().then(
      (r) => live && setLoad({ kind: 'ready', items: r.items }),
      (e) => live && setLoad({ kind: 'error', words: noticeProblemWords(e) }),
    );
    return () => {
      live = false;
    };
  }, [allowed, attempt]);

  useEffect(() => {
    if (result) resultRef.current?.focus();
  }, [result]);
  useEffect(() => {
    if (editing === null && returnFocus.current) {
      returnFocus.current = false;
      opener.current?.focus();
    }
  }, [editing]);

  const open = (next: Editing) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setResult(null);
    setEditing(next);
  };
  const cancel = () => {
    returnFocus.current = true;
    setEditing(null);
  };
  const saved = (text: string) => {
    setEditing(null);
    setResult((was) => ({ text, n: (was?.n ?? 0) + 1 }));
    setAttempt((n) => n + 1);
  };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">
            {t('ops.menu.notices', 'Notices')}
          </h1>
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'ops.notices.lead',
              'A notice shows as a banner in the CRM of the businesses it is for, from its start to its end. Each person there can dismiss it.',
            )}
          </p>
        </div>
        {allowed && editing === null ? (
          <Button onPress={() => open({ mode: 'new' })}>{t('ops.notices.new', 'New notice')}</Button>
        ) : null}
      </div>

      <p
        ref={resultRef}
        tabIndex={-1}
        role="status"
        className="text-[length:var(--text-sm)] outline-none empty:hidden"
        data-notice-result
      >
        {result?.text ?? ''}
      </p>

      {!allowed ? <PageStates state={{ kind: 'forbidden' }} /> : null}

      {allowed && editing !== null ? (
        <NoticeForm
          key={editing.mode === 'edit' ? editing.notice.id : 'new'}
          notice={editing.mode === 'edit' ? editing.notice : null}
          onCancel={cancel}
          onSaved={saved}
        />
      ) : null}

      {allowed && load.kind === 'loading' ? <PageStates state={{ kind: 'loading' }} /> : null}
      {allowed && load.kind === 'error' ? (
        <PageStates
          state={{ kind: 'error', description: load.words, onRetry: () => setAttempt((n) => n + 1) }}
        />
      ) : null}
      {allowed && load.kind === 'ready' && load.items.length === 0 ? (
        <PageStates
          state={{
            kind: 'empty',
            title: t('ops.notices.empty.title', 'No notices yet'),
            description: t(
              'ops.notices.empty.description',
              'Tell businesses about planned work or a new feature. A notice shows as a banner in their CRM.',
            ),
            icon: <Icon icon={Megaphone} name="Megaphone" />,
          }}
        />
      ) : null}
      {allowed && load.kind === 'ready' && load.items.length > 0 ? (
        <NoticeTable
          items={load.items}
          editingId={editing?.mode === 'edit' ? editing.notice.id : null}
          onEdit={(n) => open({ mode: 'edit', notice: n })}
        />
      ) : null}
    </div>
  );
}

function NoticeTable({
  items,
  editingId,
  onEdit,
}: {
  items: Notice[];
  editingId: string | null;
  onEdit: (n: Notice) => void;
}) {
  const zone = zoneName(useLocale());
  const sticky = 'sticky end-0 bg-[var(--color-surface)]';
  return (
    <section
      aria-labelledby="notices-caption"
      className={`overflow-x-auto ${PANEL}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling table region must be reachable by keyboard
      tabIndex={0}
    >
      <Table>
        <caption id="notices-caption" className="sr-only">
          {t('ops.notices.caption', '{count, plural, one {# notice} other {# notices}}', {
            count: items.length,
          })}
        </caption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('ops.notices.col.notice', 'Notice')}</TableHead>
            <TableHead scope="col">{t('ops.notices.col.state', 'State')}</TableHead>
            <TableHead scope="col">{t('ops.notices.col.audience', 'Shown to')}</TableHead>
            <TableHead scope="col">{t('ops.notices.col.startsZone', 'Starts ({zone})', { zone })}</TableHead>
            <TableHead scope="col">{t('ops.notices.col.endsZone', 'Ends ({zone})', { zone })}</TableHead>
            <TableHead scope="col">{t('ops.notices.col.email', 'E-mail to admins')}</TableHead>
            <TableHead scope="col" className={sticky}>
              <span className="sr-only">{t('ops.notices.col.actions', 'Actions')}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((n) => (
            <TableRow key={n.id} data-notice={n.id}>
              <NoticeCell notice={n} />
              <TableCell>
                <Badge variant={noticeStateTone(n.state)}>{noticeStateWord(n.state)}</Badge>
              </TableCell>
              <TableCell className="min-w-28 whitespace-normal">{audienceWords(n)}</TableCell>
              <TableCell className="min-w-32 whitespace-normal">
                <bdi>{noticeTimeWord(n.startsAt)}</bdi>
              </TableCell>
              <TableCell className="min-w-32 whitespace-normal">
                <bdi>{noticeTimeWord(n.endedAt ?? n.endsAt)}</bdi>
              </TableCell>
              <TableCell>
                {n.emailAdmins ? t('ops.notices.email.yes', 'Yes') : t('ops.notices.email.no', 'No')}
              </TableCell>
              <TableCell className={`text-end ${sticky}`}>
                {n.state === 'ended' ? null : (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={t('ops.notices.editNamed', 'Change notice: {title}', { title: n.title })}
                    aria-disabled={editingId === n.id || undefined}
                    onPress={() => editingId !== n.id && onEdit(n)}
                  >
                    {t('ops.notices.edit', 'Change')}
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

/** The title and the text, cut to two lines; "Show all" opens the whole text in place. */
function NoticeCell({ notice }: { notice: Notice }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <th
      scope="row"
      className="min-w-56 max-w-96 border-b border-[var(--color-line)] px-3 py-2 text-start align-top font-medium"
    >
      <bdi dir="auto" className="block">
        {notice.title}
      </bdi>
      <span
        id={id}
        dir="auto"
        className={`block whitespace-pre-line text-xs font-normal text-[var(--color-muted)] ${open ? '' : 'line-clamp-2'}`}
      >
        {notice.text}
      </span>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        aria-label={
          open
            ? t('ops.notices.hideTextNamed', 'Hide the text of {title}', { title: notice.title })
            : t('ops.notices.showTextNamed', 'Show all the text of {title}', { title: notice.title })
        }
        onClick={() => setOpen((o) => !o)}
        className="mt-1 text-xs font-medium text-[var(--color-accent)] underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-focus)]"
      >
        {open ? t('ops.notices.hideText', 'Show less') : t('ops.notices.showText', 'Show all')}
      </button>
    </th>
  );
}

/** A field problem with its icon, in the look of the form fields' own errors (for groups that are not one field). */
function Problem({ id, children }: { id: string; children: string }) {
  return (
    <p
      id={id}
      className="flex items-start gap-1 text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
    >
      <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

type Count =
  | { kind: 'none' }
  | { kind: 'counting' }
  | { kind: 'done'; businesses: number; unreadable: number }
  | { kind: 'error' };

function NoticeForm({
  notice,
  onCancel,
  onSaved,
}: {
  notice: Notice | null;
  onCancel: () => void;
  onSaved: (text: string) => void;
}) {
  const locale = useLocale();
  const [draft, setDraft] = useState<NoticeDraft>(() => (notice ? draftOf(notice) : emptyDraft(new Date())));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [tries, setTries] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | 'save' | 'end'>(null);
  const [options, setOptions] = useState<BusinessOptions | null | 'error'>(null);
  const [count, setCount] = useState<Count>({ kind: 'none' });
  const [names, setNames] = useState<Record<string, string>>({});
  const summary = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const request = useRef(0);
  const ids = useId();
  useFocusOnFailure(failure, summary);
  useFocusFirstError(errors, tries, form);
  const zone = zoneName(locale);

  useEffect(() => {
    form.current?.querySelector<HTMLElement>('input, textarea')?.focus();
  }, []);
  // the chosen businesses' names, for a notice being changed (the list holds their ids only)
  useEffect(() => {
    if (!notice || notice.businessIds.length === 0) return;
    let live = true;
    notices.get(notice.id).then(
      (r) =>
        live &&
        setNames((was) => ({
          ...Object.fromEntries((r.businessNames ?? []).map((b) => [b.id, b.name])),
          ...was,
        })),
      () => undefined, // the ids still show
    );
    return () => {
      live = false;
    };
  }, [notice]);
  useEffect(() => {
    let live = true;
    businesses.options().then(
      (o) => live && setOptions(o),
      () => live && setOptions('error'),
    );
    return () => {
      live = false;
    };
  }, []);

  // the count of businesses the audience reaches now, shown before saving (a moment after the last change)
  const audienceKey = JSON.stringify(audienceOf(draft));
  useEffect(() => {
    const a = JSON.parse(audienceKey) as ReturnType<typeof audienceOf>;
    if (!a) {
      setCount({ kind: 'none' });
      return;
    }
    let live = true;
    setCount({ kind: 'counting' });
    const timer = setTimeout(() => {
      notices.count(a).then(
        (r) => live && setCount({ kind: 'done', ...r }),
        () => live && setCount({ kind: 'error' }),
      );
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [audienceKey]);

  const set = <K extends keyof NoticeDraft>(key: K, value: NoticeDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors(({ [key]: _gone, ...rest }) => rest);
  };
  const toggle = (key: 'planCodes' | 'countryCodes' | 'businessIds', value: string, on: boolean) =>
    set(key, on ? [...new Set([...draft[key], value])] : draft[key].filter((v) => v !== value));
  const word = (field: string) =>
    errors[field] ? noticeFieldWord(field, errors[field] as string) : undefined;
  const problems = (p: Record<string, string>) => {
    setErrors(p);
    setTries((n) => n + 1);
  };

  const failed = (err: unknown) => {
    if (err instanceof OpsError && err.status === 422 && err.errors.length > 0)
      problems(Object.fromEntries(err.errors.map((p) => [p.field, p.code])));
    else setFailure(noticeProblemWords(err));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFailure(null);
    const found = checkNotice(draft, new Date());
    if (Object.keys(found).length > 0) return problems(found);
    const mine = ++request.current;
    setBusy('save');
    try {
      const body = noticeBody(draft);
      if (notice) await notices.edit(notice.id, body);
      else await notices.create(body);
      if (request.current !== mine) return;
      onSaved(
        notice
          ? t('ops.notices.saved', 'Notice changed.')
          : t('ops.notices.created', 'Notice saved. It shows from its start time.'),
      );
    } catch (err) {
      if (request.current === mine) failed(err);
    } finally {
      if (request.current === mine) setBusy(null);
    }
  };

  const end = async () => {
    if (!notice || busy) return;
    setFailure(null);
    if (!draft.reason) return problems({ reason: 'required' });
    const mine = ++request.current;
    setBusy('end');
    try {
      await notices.end(notice.id, draft.reason);
      if (request.current === mine)
        onSaved(t('ops.notices.ended', 'Notice ended. Businesses no longer see it.'));
    } catch (err) {
      if (request.current === mine) failed(err);
    } finally {
      if (request.current === mine) setBusy(null);
    }
  };

  const cancel = () => {
    request.current++; // an answer still on its way is dropped
    onCancel();
  };

  return (
    <form
      ref={form}
      onSubmit={submit}
      noValidate
      aria-labelledby={`${ids}-heading`}
      className={`flex flex-col gap-6 p-4 ${PANEL}`}
    >
      <h2 id={`${ids}-heading`} className="text-[length:var(--text-lg)] font-semibold">
        {notice ? t('ops.notices.editTitle', 'Change notice') : t('ops.notices.newTitle', 'New notice')}
      </h2>
      <FormErrorSummary ref={summary} message={failure} />

      <div className="grid gap-4 sm:grid-cols-2">
        <div data-field="title" className="sm:col-span-2">
          <FormField
            name="title"
            label={t('ops.notices.title', 'Title')}
            value={draft.title}
            onChange={(v) => set('title', v)}
            error={word('title')}
            isRequired
            validationBehavior="aria"
            maxLength={TITLE_MAX}
          >
            <Input autoComplete="off" />
          </FormField>
        </div>
        <div data-field="text" className="sm:col-span-2">
          <FormField
            name="text"
            label={t('ops.notices.text', 'Text')}
            description={t(
              'ops.notices.text.help',
              'Plain text, shown exactly as typed. Links and formatting are not supported.',
            )}
            value={draft.text}
            onChange={(v) => set('text', v)}
            error={word('text')}
            isRequired
            validationBehavior="aria"
            maxLength={TEXT_MAX}
          >
            <Textarea rows={4} />
          </FormField>
        </div>
        <div data-field="startsAt">
          <FormField
            name="startsAt"
            label={t('ops.notices.starts', 'Starts ({zone})', { zone })}
            description={t('ops.notices.zone.help', 'In your own time zone.')}
            value={draft.startsAt}
            onChange={(v) => set('startsAt', v)}
            error={word('startsAt')}
            isRequired
            validationBehavior="aria"
          >
            <Input type="datetime-local" dir="ltr" />
          </FormField>
        </div>
        <div data-field="endsAt">
          <FormField
            name="endsAt"
            label={t('ops.notices.ends', 'Ends ({zone})', { zone })}
            description={t('ops.notices.ends.help', 'The banner disappears at this time.')}
            value={draft.endsAt}
            onChange={(v) => set('endsAt', v)}
            error={word('endsAt')}
            isRequired
            validationBehavior="aria"
          >
            <Input type="datetime-local" dir="ltr" />
          </FormField>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <h3 id={`${ids}-who`} className="text-[length:var(--text-base)] font-medium">
          {t('ops.notices.who', 'Who sees it')}
        </h3>
        <div data-field="audience">
          <RadioGroup
            aria-labelledby={`${ids}-who`}
            value={draft.audience || null}
            onChange={(v) => set('audience', v as NoticeDraft['audience'])}
            isInvalid={Boolean(errors.audience)}
            validationBehavior="aria"
          >
            <Radio value="all">{t('ops.notices.audience.all', 'Every business')}</Radio>
            <Radio value="plan">{t('ops.notices.audience.plan', 'Businesses on some plans')}</Radio>
            <Radio value="country">{t('ops.notices.audience.country', 'Businesses in some countries')}</Radio>
            <Radio value="businesses">{t('ops.notices.audience.businesses', 'Chosen businesses')}</Radio>
            <FieldError>{word('audience')}</FieldError>
          </RadioGroup>
        </div>

        {draft.audience === 'plan' || draft.audience === 'country' ? (
          options === null ? (
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]" role="status">
              {t('ops.notices.loadingOptions', 'Loading the choices…')}
            </p>
          ) : options === 'error' ? (
            <p className="text-[length:var(--text-sm)] text-[var(--color-danger)]" role="alert">
              {t(
                'ops.notices.optionsError',
                'The choices could not be loaded. Close the form and try again.',
              )}
            </p>
          ) : (
            <CodeChoices
              field={draft.audience === 'plan' ? 'planCodes' : 'countryCodes'}
              legend={
                draft.audience === 'plan'
                  ? t('ops.notices.plans', 'Plans')
                  : t('ops.notices.countries', 'Countries')
              }
              codes={draft.audience === 'plan' ? options.plans : options.countries.map((c) => c.code)}
              label={draft.audience === 'plan' ? planWord : countryName}
              chosen={draft.audience === 'plan' ? draft.planCodes : draft.countryCodes}
              error={word(draft.audience === 'plan' ? 'planCodes' : 'countryCodes')}
              onToggle={(code, on) =>
                toggle(draft.audience === 'plan' ? 'planCodes' : 'countryCodes', code, on)
              }
            />
          )
        ) : null}

        {draft.audience === 'businesses' ? (
          <BusinessPicker
            chosen={draft.businessIds}
            names={names}
            error={word('businessIds')}
            onAdd={(b) => {
              setNames((n) => ({ ...n, [b.id]: b.name }));
              toggle('businessIds', b.id, true);
            }}
            onRemove={(id) => toggle('businessIds', id, false)}
          />
        ) : null}

        {/* mounted before any count arrives, so the first count is announced */}
        <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]" data-notice-count>
          {count.kind === 'counting'
            ? t('ops.notices.counting', 'Counting businesses…')
            : count.kind === 'error'
              ? t('ops.notices.countError', 'The businesses could not be counted just now.')
              : count.kind === 'done'
                ? `${t(
                    'ops.notices.reaches',
                    '{count, plural, =0 {Reaches no business right now.} one {Reaches # business right now.} other {Reaches # businesses right now.}}',
                    { count: count.businesses },
                  )}${
                    count.unreadable > 0
                      ? ` ${t(
                          'ops.notices.unreadable',
                          '{count, plural, one {# more could not be read just now.} other {# more could not be read just now.}}',
                          { count: count.unreadable },
                        )}`
                      : ''
                  }`
                : ''}
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div data-field="emailAdmins" className="sm:col-span-2">
          <Checkbox isSelected={draft.emailAdmins} onChange={(v) => set('emailAdmins', v)}>
            <span className="flex flex-col">
              <span>{t('ops.notices.emailAdmins', 'Also e-mail the admins of these businesses')}</span>
              <span className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {t(
                  'ops.notices.emailAdmins.help',
                  'Sent once per business when the notice starts. A change later is not sent again.',
                )}
              </span>
            </span>
          </Checkbox>
        </div>
        <div data-field="reason">
          <LabelledSelect
            label={t('ops.form.reason', 'Reason')}
            selectedKey={draft.reason || null}
            onChange={(v) => set('reason', v)}
            error={word('reason')}
            isRequired
          >
            {noticeReasons().map((o) => (
              <SelectItem key={o.code} id={o.code}>
                {o.label}
              </SelectItem>
            ))}
          </LabelledSelect>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-line)] pt-4">
        <div>
          {notice ? (
            <Button variant="outline" aria-disabled={busy !== null || undefined} onPress={end}>
              {busy === 'end' ? t('ops.notices.ending', 'Ending…') : t('ops.notices.endNow', 'End now')}
            </Button>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onPress={cancel}>
            {t('ops.form.cancel', 'Cancel')}
          </Button>
          <Button type="submit" aria-disabled={busy !== null || undefined}>
            {busy === 'save'
              ? t('ops.notices.saving', 'Saving…')
              : notice
                ? t('ops.notices.saveChange', 'Save changes')
                : t('ops.notices.save', 'Save notice')}
          </Button>
        </div>
      </div>
    </form>
  );
}

function CodeChoices({
  field,
  legend,
  codes,
  label,
  chosen,
  error,
  onToggle,
}: {
  field: string;
  legend: string;
  codes: string[];
  label: (code: string) => string;
  chosen: string[];
  error: string | undefined;
  onToggle: (code: string, on: boolean) => void;
}) {
  const id = useId();
  return (
    <fieldset
      data-field={field}
      className="flex flex-col gap-2"
      {...(error ? { 'aria-describedby': `${id}-error` } : {})}
    >
      <legend className="mb-1 text-[length:var(--text-sm)] font-medium">{legend}</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {codes.map((code) => (
          <Checkbox
            key={code}
            isSelected={chosen.includes(code)}
            onChange={(on) => onToggle(code, on)}
            isInvalid={Boolean(error)}
          >
            {label(code)}
          </Checkbox>
        ))}
      </div>
      {error ? <Problem id={`${id}-error`}>{error}</Problem> : null}
    </fieldset>
  );
}

function BusinessPicker({
  chosen,
  names,
  error,
  onAdd,
  onRemove,
}: {
  chosen: string[];
  names: Record<string, string>;
  error: string | undefined;
  onAdd: (b: BusinessRow) => void;
  onRemove: (id: string) => void;
}) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<BusinessRow[] | null | 'error' | 'searching'>(null);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  // after Remove: focus the Remove of the business that took its place (or the one before), else the search field
  const remove = (bid: string) => {
    const at = chosen.indexOf(bid);
    const next = chosen[at + 1] ?? chosen[at - 1];
    onRemove(bid);
    requestAnimationFrame(() => {
      const target =
        (next ? box.current?.querySelector<HTMLElement>(`[data-remove="${next}"]`) : null) ??
        box.current?.querySelector<HTMLElement>('input[name="businessSearch"]');
      target?.focus();
    });
  };
  const search = async () => {
    if (!q.trim() || found === 'searching') return;
    setFound('searching');
    try {
      const page = await businesses.list(NO_FILTERS, q);
      setFound(page.items.filter((b): b is BusinessRow => b.readable));
    } catch {
      setFound('error');
    }
  };
  return (
    <div ref={box} data-field="businessIds" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-64 flex-1">
          <FormField
            name="businessSearch"
            label={t('ops.notices.findBusiness', 'Find a business')}
            description={t('ops.notices.findBusiness.help', 'Part of its name, or its whole id.')}
            value={q}
            onChange={setQ}
            error={error}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void search();
              }
            }}
          >
            <Input autoComplete="off" />
          </FormField>
        </div>
        <Button
          variant="outline"
          aria-disabled={found === 'searching' || undefined}
          onPress={() => void search()}
        >
          {t('ops.notices.find', 'Find')}
        </Button>
      </div>
      <div role="status" className="text-[length:var(--text-sm)]">
        {found === 'searching' ? t('ops.notices.searching', 'Searching…') : null}
        {found === 'error' ? t('ops.notices.searchError', 'The search did not work. Try again.') : null}
        {Array.isArray(found) && found.length === 0 ? t('ops.notices.noMatch', 'No business matches.') : null}
      </div>
      {Array.isArray(found) && found.length > 0 ? (
        <ul aria-label={t('ops.notices.results', 'Search results')} className="flex flex-col gap-1">
          {found.map((b) => (
            <li key={b.id} className="flex items-center justify-between gap-2 text-[length:var(--text-sm)]">
              <span>
                {b.name} <bdi className="font-mono text-xs text-[var(--color-muted)]">{shortId(b.id)}</bdi>
              </span>
              <Button
                variant="outline"
                size="sm"
                aria-disabled={chosen.includes(b.id) || undefined}
                aria-label={
                  chosen.includes(b.id)
                    ? t('ops.notices.addedNamed', 'Added: {name}', { name: b.name })
                    : t('ops.notices.addNamed', 'Add {name}', { name: b.name })
                }
                onPress={() => !chosen.includes(b.id) && onAdd(b)}
              >
                {chosen.includes(b.id) ? t('ops.notices.added', 'Added') : t('ops.notices.add', 'Add')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-col gap-1">
        <h3 id={`${id}-chosen`} className="text-[length:var(--text-sm)] font-medium">
          {t(
            'ops.notices.chosen',
            '{count, plural, =0 {No business chosen} one {# business chosen} other {# businesses chosen}}',
            {
              count: chosen.length,
            },
          )}
        </h3>
        {chosen.length > 0 ? (
          <ul aria-labelledby={`${id}-chosen`} className="flex flex-col gap-1">
            {chosen.map((bid) => (
              <li key={bid} className="flex items-center justify-between gap-2 text-[length:var(--text-sm)]">
                <span>
                  {names[bid] ?? null}{' '}
                  <bdi className="font-mono text-xs text-[var(--color-muted)]">{shortId(bid)}</bdi>
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  data-remove={bid}
                  aria-label={t('ops.notices.removeNamed', 'Remove {name}', {
                    name: names[bid] ?? shortId(bid),
                  })}
                  onPress={() => remove(bid)}
                >
                  {t('ops.notices.remove', 'Remove')}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
