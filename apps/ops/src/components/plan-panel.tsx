// Business -> Plan and limits (M17-08). Every role reads the plan, the overrides and the limits in effect (plan.read).
// The owner changes the plan or the overrides: Preview (set-plan's dry run), a reason and a ticket, then the change, the same
// function and refusals as tools/ops/set-plan.ts. An override outside the plan's bounds is refused here, by the server and
// by the database trigger.

import {
  type BusinessPlan,
  type Catalogue,
  type LimitValues,
  type PlanSet,
  plans,
} from '@ops/api/business-actions';
import { ActionFlow, ActionPanel, ResultNote, useOpenerFocus } from '@ops/components/action-flow';
import { LabelledSelect } from '@ops/components/business-form-parts';
import { actionFieldWord, limitWord } from '@ops/lib/action-words';
import { checkOverrides } from '@ops/lib/business-actions';
import { dateWord, planWord } from '@ops/lib/business-words';
import { isolate, t } from '@ops/lib/t';
import { type ReactNode, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectItem } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type Load =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; plan: BusinessPlan; catalogue: Catalogue };

const typedOf = (overrides: LimitValues): Record<string, string> =>
  Object.fromEntries(Object.entries(overrides).map(([k, v]) => [k, String(v)]));

function LimitsTable({
  caption,
  rows,
}: {
  caption: string;
  rows: {
    name: string;
    plan: number | undefined;
    override: number | undefined;
    effect: number | undefined;
  }[];
}) {
  return (
    <div className="overflow-x-auto">
      <Table>
        <caption className="sr-only">{caption}</caption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('ops.plan.col.limit', 'Limit')}</TableHead>
            <TableHead scope="col" className="text-end">
              {t('ops.plan.col.plan', 'Plan gives')}
            </TableHead>
            <TableHead scope="col" className="text-end">
              {t('ops.plan.col.override', 'Override')}
            </TableHead>
            <TableHead scope="col" className="text-end">
              {t('ops.plan.col.effect', 'In effect')}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.name}>
              <th
                scope="row"
                className="border-b border-[var(--color-line)] px-3 py-2 text-start font-normal"
              >
                {limitWord(r.name)}
              </th>
              <TableCell className="text-end tabular-nums">{r.plan ?? '—'}</TableCell>
              <TableCell className="text-end tabular-nums">{r.override ?? '—'}</TableCell>
              <TableCell className="text-end font-medium tabular-nums">{r.effect ?? '—'}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function PlanPanel({
  businessId,
  canChange,
  canEditPlans,
  onChanged,
}: {
  businessId: string;
  canChange: boolean;
  canEditPlans: boolean;
  onChanged: () => void;
}) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [planCode, setPlanCode] = useState('');
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<{ seq: number; set: PlanSet } | null>(null);
  const opener = useOpenerFocus();

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Try again and the reload after a change
  useEffect(() => {
    let live = true;
    Promise.all([plans.ofBusiness(businessId), plans.catalogue()]).then(
      ([plan, catalogue]) => live && setLoad({ kind: 'ready', plan, catalogue }),
      () => live && setLoad({ kind: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [businessId, attempt]);

  const title = t('ops.plan.title', 'Plan and limits');
  if (load.kind === 'loading')
    return (
      <ActionPanel id="plan-panel" title={title}>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('ops.loading', 'Loading…')}
        </p>
      </ActionPanel>
    );
  if (load.kind === 'error')
    return (
      <ActionPanel id="plan-panel" title={title}>
        <p className="text-[length:var(--text-sm)]">{t('ops.plan.error', 'The plan could not be loaded.')}</p>
        <div>
          <Button variant="outline" onPress={() => setAttempt((n) => n + 1)}>
            {t('ops.state.error.retry', 'Try again')}
          </Button>
        </div>
      </ActionPanel>
    );

  const { plan, catalogue } = load;
  const planOf = (code: string) => catalogue.plans.find((p) => p.code === code);
  const current = planOf(plan.planCode);
  const chosen = planOf(planCode || plan.planCode);
  const overridable = catalogue.limits.filter((l) => l.overridable);

  const startEdit = () => {
    setPlanCode(plan.planCode);
    setTyped(typedOf(plan.overrides));
    setFieldErrors({});
    setResult(null);
    setOpen(true);
  };

  const checked = () => checkOverrides(typed, catalogue.limits, chosen?.bounds ?? {});
  const fieldError = (name: string) =>
    fieldErrors[name] ? actionFieldWord(name, fieldErrors[name] as string) : undefined;

  const previewOf = (r: PlanSet): ReactNode => (
    <>
      <p>
        {t('ops.plan.preview.lead', 'The business would have {plan} with these limits.', {
          plan: isolate(planWord(r.planCode)),
        })}
      </p>
      <LimitsTable
        caption={t('ops.plan.preview.caption', 'Limits after the change')}
        rows={catalogue.limits.map((l) => ({
          name: l.name,
          plan: planOf(r.planCode)?.limits[l.name],
          override: r.overrides[l.name],
          effect: r.limits[l.name],
        }))}
      />
    </>
  );

  return (
    <ActionPanel
      id="plan-panel"
      title={title}
      lead={
        plan.effectiveFrom
          ? t('ops.plan.lead', '{plan}, since {date}.', {
              plan: isolate(planWord(plan.planCode)),
              date: isolate(dateWord(plan.effectiveFrom)),
            })
          : t('ops.plan.leadDefault', '{plan}, the starting plan.', {
              plan: isolate(planWord(plan.planCode)),
            })
      }
    >
      {result ? (
        <ResultNote key={result.seq}>
          {t('ops.plan.done', 'Plan saved. The business now has {plan}.', {
            plan: isolate(planWord(result.set.planCode)),
          })}
        </ResultNote>
      ) : null}

      <LimitsTable
        caption={t('ops.plan.caption', 'Limits of this business')}
        rows={catalogue.limits.map((l) => ({
          name: l.name,
          plan: current?.limits[l.name],
          override: plan.overrides[l.name],
          effect: plan.limits[l.name],
        }))}
      />

      {canChange && !open ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button id={opener.openerId('change')} variant="outline" onPress={startEdit}>
            {t('ops.plan.change', 'Change plan or overrides')}
          </Button>
          {canEditPlans ? (
            <Link
              to="/platform/plans"
              className="text-[length:var(--text-sm)] text-[var(--color-accent)] underline-offset-4 hover:underline"
            >
              {t('ops.plan.editCatalogue', 'Edit the plans')}
            </Link>
          ) : null}
        </div>
      ) : null}

      {canChange && open ? (
        <ActionFlow
          labelledBy="plan-panel"
          reasonKind="plan"
          fields={['planCode', ...overridable.map((l) => l.name)]}
          draftKey={JSON.stringify([planCode, typed])}
          check={() => checked().problems}
          onFieldProblems={setFieldErrors}
          preview={async () =>
            previewOf(await plans.preview(businessId, { planCode, overrides: checked().overrides }))
          }
          run={async (why) => {
            const set = await plans.set(businessId, { planCode, overrides: checked().overrides, ...why });
            setOpen(false);
            setResult((r) => ({ seq: (r?.seq ?? 0) + 1, set }));
            setAttempt((n) => n + 1);
            onChanged();
          }}
          confirmLabel={t('ops.plan.save', 'Save plan')}
          onCancel={() => {
            opener.cancelled('change');
            setOpen(false);
          }}
        >
          <div className="max-w-sm" data-field="planCode">
            <LabelledSelect
              label={t('ops.plan.field.plan', 'Plan')}
              selectedKey={planCode || null}
              onChange={setPlanCode}
              error={fieldError('planCode')}
              isRequired
            >
              {catalogue.plans.map((p) => (
                <SelectItem key={p.code} id={p.code}>
                  {planWord(p.code)}
                </SelectItem>
              ))}
            </LabelledSelect>
          </div>
          <fieldset className="flex flex-col gap-3">
            <legend className="mb-2 text-[length:var(--text-sm)] font-medium">
              {t('ops.plan.overrides', 'Overrides')}
            </legend>
            <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'ops.plan.overrides.help',
                'Leave a box empty to use the plan’s value. Rate limits come from the plan only.',
              )}
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              {overridable.map((l) => {
                const b = chosen?.bounds[l.name];
                return (
                  <FormField
                    key={l.name}
                    name={l.name}
                    label={limitWord(l.name)}
                    description={
                      b
                        ? t('ops.plan.overrides.bounds', 'Plan gives {value}. Allowed {min} to {max}.', {
                            value: chosen?.limits[l.name] ?? '—',
                            min: b.min,
                            max: b.max,
                          })
                        : undefined
                    }
                    value={typed[l.name] ?? ''}
                    onChange={(v) => {
                      setTyped((x) => ({ ...x, [l.name]: v }));
                      setFieldErrors(({ [l.name]: _gone, ...rest }) => rest);
                    }}
                    error={fieldError(l.name)}
                    validationBehavior="aria"
                  >
                    <Input dir="ltr" inputMode="numeric" autoComplete="off" className="tabular-nums" />
                  </FormField>
                );
              })}
            </div>
          </fieldset>
        </ActionFlow>
      ) : null}
    </ActionPanel>
  );
}
