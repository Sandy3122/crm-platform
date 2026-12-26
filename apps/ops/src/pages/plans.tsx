// Platform -> Plans (M17-08, owner only): every plan's limits and the range a business's override must stay in, side by side;
// edit a plan or add one. Preview tells how many businesses are on the plan and how many hold an override the new bounds
// would refuse (then the save is refused too). The database trigger checks the same shape again.

import { type Catalogue, type LimitInfo, type PlanEditPreview, plans } from '@ops/api/business-actions';
import { ActionFlow, ActionPanel, ResultNote, useOpenerFocus } from '@ops/components/action-flow';
import { PageStates } from '@ops/components/page-states';
import { actionFieldWord, limitWord } from '@ops/lib/action-words';
import { checkPlanDraft, draftOf, type PlanDraftRow } from '@ops/lib/business-actions';
import { planWord } from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; catalogue: Catalogue };
type Editing = { code: string; isNew: boolean } | null;

function Overview({ catalogue }: { catalogue: Catalogue }) {
  return (
    <section
      aria-labelledby="plans-overview"
      className="overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling table region must be reachable by keyboard
      tabIndex={0}
    >
      <Table>
        <caption id="plans-overview" className="sr-only">
          {t('ops.plans.overview', 'Limits of every plan, with the range an override must stay in')}
        </caption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('ops.plan.col.limit', 'Limit')}</TableHead>
            {catalogue.plans.map((p) => (
              <TableHead key={p.code} scope="col" className="text-end">
                {planWord(p.code)}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {catalogue.limits.map((l) => (
            <TableRow key={l.name}>
              <th
                scope="row"
                className="border-b border-[var(--color-line)] px-3 py-2 text-start font-normal"
              >
                {limitWord(l.name)}
                {l.overridable ? null : (
                  <span className="block text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {t('ops.plans.planOnly', 'Plan only')}
                  </span>
                )}
              </th>
              {catalogue.plans.map((p) => {
                const b = p.bounds[l.name];
                return (
                  <TableCell key={p.code} className="text-end tabular-nums">
                    <span className="font-medium">{p.limits[l.name] ?? '—'}</span>
                    {b ? (
                      <span className="block text-[length:var(--text-sm)] text-[var(--color-muted)]">
                        {t('ops.plans.range', '{min} to {max}', { min: b.min, max: b.max })}
                      </span>
                    ) : null}
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

function NumberCell({
  label,
  value,
  onChange,
  error,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  error: string | undefined;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Input
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        dir="ltr"
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-28 text-end tabular-nums aria-[invalid=true]:border-[color:var(--color-danger)]"
      />
      {error ? (
        <span
          id={`${id}-error`}
          className="max-w-40 text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
        >
          {error}
        </span>
      ) : null}
    </div>
  );
}

function Editor({
  catalogue,
  editing,
  onDone,
  onCancel,
}: {
  catalogue: Catalogue;
  editing: { code: string; isNew: boolean };
  onDone: (saved: { code: string; created: boolean }) => void;
  onCancel: () => void;
}) {
  const base = catalogue.plans.find((p) => p.code === editing.code);
  const [code, setCode] = useState(editing.isNew ? '' : editing.code);
  const [rows, setRows] = useState<Record<string, PlanDraftRow>>(() =>
    draftOf(catalogue.limits, editing.isNew ? catalogue.plans.at(-1) : base),
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const draft = () =>
    checkPlanDraft(
      { code, isNew: editing.isNew, existing: catalogue.plans.map((p) => p.code), rows },
      catalogue.limits,
    );
  const word = (f: string) =>
    fieldErrors[f] ? actionFieldWord(f.includes('.') ? 'limit' : f, fieldErrors[f] as string) : undefined;
  const set = (name: string, key: keyof PlanDraftRow, v: string) => {
    setRows((r) => ({ ...r, [name]: { ...(r[name] as PlanDraftRow), [key]: v } }));
    setFieldErrors(({ [`${name}.${key}`]: _gone, ...rest }) => rest);
  };
  const fields = [
    'code',
    ...catalogue.limits.flatMap((l: LimitInfo) => [`${l.name}.value`, `${l.name}.min`, `${l.name}.max`]),
    ...catalogue.limits.map((l) => l.name),
  ];
  const target = code.trim();
  const title = editing.isNew
    ? t('ops.plans.add', 'Add a plan')
    : t('ops.plans.editOne', 'Edit {plan}', { plan: planWord(editing.code) });

  const previewOf = (p: PlanEditPreview) => (
    <>
      <p>
        {p.created
          ? t('ops.plans.preview.new', 'A new plan, {plan}. No business is on it yet.', {
              plan: planWord(p.code),
            })
          : t(
              'ops.plans.preview.existing',
              '{count, plural, one {# business is} other {# businesses are}} on {plan}. They get the new values at once.',
              { count: p.businessesOnPlan, plan: planWord(p.code) },
            )}
      </p>
      {p.overridesOutside > 0 ? (
        <p className="text-[color:var(--color-danger)]">
          {t(
            'ops.plans.preview.outside',
            '{count, plural, one {# business has} other {# businesses have}} an override the new bounds would not allow. Saving will be refused until those overrides change.',
            { count: p.overridesOutside },
          )}
        </p>
      ) : null}
    </>
  );

  return (
    <ActionPanel id="plan-editor" title={title}>
      <ActionFlow
        labelledBy="plan-editor"
        reasonKind="planEdit"
        ticketOptional
        fields={fields}
        draftKey={JSON.stringify([code, rows])}
        check={() => draft().problems}
        onFieldProblems={setFieldErrors}
        preview={async () => {
          const d = draft();
          return previewOf(await plans.previewEdit(target, { limits: d.limits, bounds: d.bounds }));
        }}
        run={async (why) => {
          const d = draft();
          onDone(
            await plans.save(target, {
              limits: d.limits,
              bounds: d.bounds,
              reason: why.reason,
              ...(why.ticket ? { ticket: why.ticket } : {}),
            }),
          );
        }}
        confirmLabel={t('ops.plans.save', 'Save plan')}
        onCancel={onCancel}
      >
        {editing.isNew ? (
          <div className="max-w-xs">
            <FormField
              name="code"
              label={t('ops.plans.code', 'Plan code')}
              description={t('ops.plans.code.help', 'Lower-case letters, digits or underscores, like plan3.')}
              value={code}
              onChange={(v) => {
                setCode(v);
                setFieldErrors(({ code: _gone, ...rest }) => rest);
              }}
              error={word('code')}
              isRequired
              validationBehavior="aria"
            >
              <Input dir="ltr" autoComplete="off" spellCheck={false} className="font-mono" />
            </FormField>
          </div>
        ) : null}
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'ops.plans.editor.help',
            'Each limit needs its value and the lowest and highest a business’s override may be. The value must sit between them. Plan-only limits take a value only.',
          )}
        </p>
        <div className="overflow-x-auto">
          <Table>
            <caption className="sr-only">{title}</caption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('ops.plan.col.limit', 'Limit')}</TableHead>
                <TableHead scope="col">{t('ops.plans.col.value', 'Value')}</TableHead>
                <TableHead scope="col">{t('ops.plans.col.min', 'Lowest override')}</TableHead>
                <TableHead scope="col">{t('ops.plans.col.max', 'Highest override')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {catalogue.limits.map((l) => {
                const row = rows[l.name] as PlanDraftRow;
                const name = limitWord(l.name);
                return (
                  <TableRow key={l.name}>
                    <th
                      scope="row"
                      className="border-b border-[var(--color-line)] px-3 py-2 text-start font-normal"
                    >
                      {name}
                      {l.overridable ? null : (
                        <span className="block text-[length:var(--text-sm)] text-[var(--color-muted)]">
                          {t('ops.plans.planOnly', 'Plan only')}
                        </span>
                      )}
                    </th>
                    {(['value', 'min', 'max'] as const).map((key) =>
                      key !== 'value' && !l.overridable ? (
                        <TableCell key={key} className="text-[var(--color-muted)]">
                          <span aria-hidden="true">—</span>
                          <span className="sr-only">{t('ops.plans.noOverride', 'No override allowed')}</span>
                        </TableCell>
                      ) : (
                        <TableCell key={key}>
                          <NumberCell
                            label={t('ops.plans.cell', '{limit}: {column}', {
                              limit: name,
                              column:
                                key === 'value'
                                  ? t('ops.plans.col.value', 'Value')
                                  : key === 'min'
                                    ? t('ops.plans.col.min', 'Lowest override')
                                    : t('ops.plans.col.max', 'Highest override'),
                            })}
                            value={row[key]}
                            onChange={(v) => set(l.name, key, v)}
                            error={word(`${l.name}.${key}`) ?? (key === 'value' ? word(l.name) : undefined)}
                          />
                        </TableCell>
                      ),
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </ActionFlow>
    </ActionPanel>
  );
}

export function PlansPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const allowed = canOpen(me?.role, 'platform');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<Editing>(null);
  const [saved, setSaved] = useState<{ seq: number; code: string; created: boolean } | null>(null);
  const opener = useOpenerFocus();
  useTitle(t('ops.plans.title', 'Plans'));

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Try again and the reload after a save
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    plans.catalogue().then(
      (catalogue) => live && setLoad({ kind: 'ready', catalogue }),
      () => live && setLoad({ kind: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [allowed, attempt]);

  const head = (
    <>
      <Link
        to="/platform"
        className="text-[length:var(--text-sm)] text-[var(--color-accent)] underline-offset-4 hover:underline"
      >
        {t('ops.plans.back', 'Back to platform')}
      </Link>
      <div className="flex flex-col gap-1">
        <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">
          {t('ops.plans.title', 'Plans')}
        </h1>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'ops.plans.lead',
            'What each plan gives a business, and how far an owner may override it for one business.',
          )}
        </p>
      </div>
    </>
  );

  if (!allowed)
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {head}
        <PageStates state={{ kind: 'forbidden' }} />
      </div>
    );
  if (load.kind !== 'ready')
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {head}
        <PageStates
          state={
            load.kind === 'loading'
              ? { kind: 'loading' }
              : { kind: 'error', onRetry: () => setAttempt((n) => n + 1) }
          }
        />
      </div>
    );

  const { catalogue } = load;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      {head}
      {saved ? (
        <ResultNote key={saved.seq}>
          {saved.created
            ? t('ops.plans.created', '{plan} added.', { plan: planWord(saved.code) })
            : t('ops.plans.saved', '{plan} saved.', { plan: planWord(saved.code) })}
        </ResultNote>
      ) : null}
      <Overview catalogue={catalogue} />
      {editing ? (
        <Editor
          key={`${editing.code}-${editing.isNew}`}
          catalogue={catalogue}
          editing={editing}
          onCancel={() => {
            opener.cancelled(editing.isNew ? 'add' : editing.code);
            setEditing(null);
          }}
          onDone={(r) => {
            setEditing(null);
            setSaved((s) => ({ seq: (s?.seq ?? 0) + 1, ...r }));
            setAttempt((n) => n + 1);
          }}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          {catalogue.plans.map((p) => (
            <Button
              key={p.code}
              id={opener.openerId(p.code)}
              variant="outline"
              onPress={() => {
                setSaved(null);
                setEditing({ code: p.code, isNew: false });
              }}
            >
              {t('ops.plans.editOne', 'Edit {plan}', { plan: planWord(p.code) })}
            </Button>
          ))}
          <Button
            id={opener.openerId('add')}
            onPress={() => {
              setSaved(null);
              setEditing({ code: '', isNew: true });
            }}
          >
            {t('ops.plans.add', 'Add a plan')}
          </Button>
        </div>
      )}
    </div>
  );
}
