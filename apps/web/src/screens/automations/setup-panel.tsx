// The inside of one Setup (M16-08d): its name, "Only if" with the conditions, "Do this" with the steps, and one sentence that
// sums it up. It changes nothing itself: every change goes out through `ops`, so the page keeps the one copy of the automation.
import { Plus } from 'lucide-react';
import { useId } from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/records/form-fields';
import { t } from '@/records/t';
import { ConditionRow } from './condition-row';
import type { Lookups } from './lookups';
import {
  conditionFieldsFor,
  type EditorDoc,
  type EditorSetup,
  type EditorStep,
  type LimitReason,
  limitReason,
  type Section,
  type SetupMode,
} from './model';
import type { Notes } from './notes';
import { RowNotes } from './row-card';
import { SetupMenu } from './setup-tabs';
import { anchorOptions, StepCard } from './step-card';
import {
  actionTitle,
  doThisWords,
  emptySetupWords,
  limitWords,
  modeWords,
  noneModeViewWords,
  noneModeWords,
  onlyForWords,
  onlyIfWords,
  recordWord,
  type SummaryNames,
  setupSummary,
} from './words';

export type AddConditionKind = 'field' | 'business_hours' | 'contact_tag' | 'visit';

export type AddStepKind =
  | { kind: 'action'; action: string }
  | { kind: 'wait' }
  | { kind: 'wait_anchor' }
  | { kind: 'wait_event' }
  | { kind: 'condition'; condition: AddConditionKind };

export interface SetupOps {
  rename: (title: string) => void;
  setMode: (mode: SetupMode) => void;
  addCondition: (kind: AddConditionKind) => void;
  addStep: (kind: AddStepKind) => void;
  change: (section: Section, row: EditorStep) => void;
  moveRow: (section: Section, rowId: string, delta: -1 | 1) => void;
  removeRow: (section: Section, rowId: string) => void;
  copy: () => void;
  moveSetup: (delta: -1 | 1) => void;
  remove: () => void;
}

export function SetupPanel({
  setup,
  position,
  total,
  doc,
  lookups,
  names,
  notes,
  readOnly,
  ops,
  isOpen,
  toggle,
  titleInputId,
  canRemove,
}: {
  setup: EditorSetup;
  position: number;
  total: number;
  doc: EditorDoc;
  lookups: Lookups;
  names: SummaryNames;
  notes: Notes;
  readOnly: boolean;
  ops: SetupOps;
  isOpen: (rowId: string, rows: readonly EditorStep[]) => boolean;
  toggle: (rowId: string, open: boolean) => void;
  titleInputId: string;
  canRemove: boolean;
}) {
  const { limits } = lookups;
  const stepLimit: LimitReason | null = limitReason(doc, limits, { add: 'step', setupId: setup.id });
  const conditionLimit: LimitReason | null = limitReason(doc, limits, {
    add: 'condition',
    setupId: setup.id,
  });
  const copyLimit: LimitReason | null = limitReason(doc, limits, { add: 'copy', setupId: setup.id });
  const stepHint = useId();
  const condHint = useId();
  const kinds = lookups.entity;
  const actions = [
    ...new Set(
      (lookups.catalogue?.actions ?? [])
        .filter((a) => a.entity_types.length === 0 || (kinds !== undefined && a.entity_types.includes(kinds)))
        .map((a) => a.kind),
    ),
  ];
  // an action the server offers only for other record types stays in the menu, off, and says for which (never left out silently)
  const unavailable =
    kinds === undefined
      ? []
      : [
          ...new Map(
            (lookups.catalogue?.actions ?? [])
              .filter((a) => a.entity_types.length > 0 && !a.entity_types.includes(kinds))
              .map((a) => [a.kind, a.entity_types] as const),
          ),
        ].filter(([kind]) => !actions.includes(kind));
  const events = (lookups.catalogue?.triggers ?? []).filter((x) => x.entity_type === lookups.entity);
  const lead = recordWord(lookups.entity);
  const conditionTypes = [
    {
      id: 'field' as const,
      label: t('builder.addCondition.field', 'A field of the {lead}', { lead }),
      show: conditionFieldsFor(lookups.conditionFields, lookups.entity).length > 0,
    },
    {
      id: 'business_hours' as const,
      label: t('builder.addCondition.hours', 'The Location is open or closed'),
      show: lookups.entity === 'booking' || lookups.entity === 'inquiry',
    },
    {
      id: 'contact_tag' as const,
      label: t('builder.addCondition.tag', 'The person has a tag'),
      show: ['booking', 'inquiry', 'contact'].includes(lookups.entity ?? ''),
    },
    {
      id: 'visit' as const,
      label: t('builder.addCondition.visit', 'The visits of the person'),
      show: ['booking', 'inquiry', 'contact'].includes(lookups.entity ?? ''),
    },
  ].filter((c) => c.show);
  const continueWords: Record<AddConditionKind, string> = {
    field: t('builder.step.continueField', 'Continue only if a field of the {lead} ...', { lead }),
    business_hours: t('builder.step.continueHours', 'Continue only if the Location is open or closed'),
    contact_tag: t('builder.step.continueTag', 'Continue only if the person has a tag'),
    visit: '',
  };
  const setupNotes = notes.bySetup.get(setup.id) ?? [];
  return (
    <div className="flex flex-col gap-5" data-setup={setup.id}>
      <p
        data-summary=""
        className="rounded-[var(--radius-control)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)]"
      >
        <span className="font-medium">{t('builder.summary.label', 'In short')}</span>
        <span aria-hidden="true">: </span>
        {setupSummary(setup, names)}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 basis-60">
          <Field
            label={t('builder.setup.name', 'Name of this Setup (optional)')}
            value={setup.title}
            isDisabled={readOnly}
            name={`${setup.id}.title`}
            maxLength={limits.titleChars}
            description={t('builder.setup.nameHelp', 'Up to {n} characters.', { n: limits.titleChars })}
            onChange={ops.rename}
          >
            <Input id={titleInputId} />
          </Field>
        </div>
        {readOnly ? null : (
          <SetupMenu
            position={position}
            total={total}
            canRemove={canRemove}
            copyReason={copyLimit ? limitWords(copyLimit, limits) : null}
            onRename={() => document.getElementById(titleInputId)?.focus()}
            onCopy={ops.copy}
            onMove={ops.moveSetup}
            onRemove={ops.remove}
          />
        )}
      </div>
      {copyLimit && !readOnly ? (
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {limitWords(copyLimit, limits)}
        </p>
      ) : null}
      <RowNotes notes={setupNotes} />

      <section aria-labelledby={`${setup.id}-if`} className="flex flex-col gap-3">
        <h3
          id={`${setup.id}-if`}
          className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]"
        >
          {onlyIfWords()}
        </h3>
        {setup.conditions.length > 0 ? (
          <div className="w-56">
            <SelectField
              name={`${setup.id}.mode`}
              label={t('builder.mode.label', 'Run when')}
              value={setup.mode === 'any' ? 'any' : 'all'}
              isDisabled={readOnly}
              options={(['all', 'any'] as const).map((m) => ({ id: m, label: modeWords(m) }))}
              onChange={(v) => ops.setMode(v === 'any' ? 'any' : 'all')}
            />
          </div>
        ) : (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {readOnly ? noneModeViewWords(lookups.entity) : noneModeWords(lookups.entity)}
          </p>
        )}
        {setup.conditions.length > 0 ? (
          <ol className="flex flex-col gap-2">
            {setup.conditions.map((row, i) => (
              <ConditionRow
                key={row.id}
                row={row}
                position={i + 1}
                total={setup.conditions.length}
                lookups={lookups}
                names={names}
                open={isOpen(row.id, setup.conditions)}
                onToggle={() => toggle(row.id, !isOpen(row.id, setup.conditions))}
                onChange={(next) => ops.change('conditions', next)}
                onMove={(d) => ops.moveRow('conditions', row.id, d)}
                onRemove={() => ops.removeRow('conditions', row.id)}
                notes={notes.byRow.get(row.id) ?? []}
                readOnly={readOnly}
              />
            ))}
          </ol>
        ) : null}
        {readOnly ? null : (
          <div className="flex flex-col gap-1">
            <div>
              <DropdownMenu>
                <Button
                  variant="outline"
                  size="sm"
                  data-add-condition=""
                  aria-describedby={conditionLimit ? condHint : undefined}
                  className={conditionLimit ? 'opacity-60' : undefined}
                >
                  <Icon icon={Plus} name="Plus" className="size-4" />
                  {t('builder.addCondition', 'Add a condition')}
                </Button>
                <DropdownMenuContent placement="bottom start">
                  {conditionTypes.map((c) => (
                    <DropdownMenuItem
                      key={c.id}
                      isDisabled={conditionLimit !== null}
                      onAction={() => ops.addCondition(c.id)}
                    >
                      {c.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {conditionLimit ? (
              <p id={condHint} className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {limitWords(conditionLimit, limits)}
              </p>
            ) : null}
          </div>
        )}
      </section>

      <section aria-labelledby={`${setup.id}-do`} className="flex flex-col gap-3">
        <h3
          id={`${setup.id}-do`}
          className="text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]"
        >
          {doThisWords()}
        </h3>
        {setup.steps.length === 0 ? (
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{emptySetupWords()}</p>
        ) : (
          <ol className="flex flex-col gap-2">
            {setup.steps.map((row, i) => (
              <StepCard
                key={row.id}
                row={row}
                position={i + 1}
                total={setup.steps.length}
                lookups={lookups}
                names={names}
                open={isOpen(row.id, setup.steps)}
                onToggle={() => toggle(row.id, !isOpen(row.id, setup.steps))}
                onChange={(next) => ops.change('steps', next)}
                onMove={(d) => ops.moveRow('steps', row.id, d)}
                onRemove={() => ops.removeRow('steps', row.id)}
                notes={notes.byRow.get(row.id) ?? []}
                readOnly={readOnly}
              />
            ))}
          </ol>
        )}
        {readOnly ? null : (
          <div className="flex flex-col gap-1">
            <div>
              <DropdownMenu>
                <Button
                  variant="outline"
                  size="sm"
                  data-add-step=""
                  aria-describedby={stepLimit ? stepHint : undefined}
                  className={stepLimit ? 'opacity-60' : undefined}
                >
                  <Icon icon={Plus} name="Plus" className="size-4" />
                  {t('builder.addStep', 'Add a step')}
                </Button>
                <DropdownMenuContent placement="bottom start">
                  {actions.map((a) => (
                    <DropdownMenuItem
                      key={a}
                      isDisabled={stepLimit !== null}
                      onAction={() => ops.addStep({ kind: 'action', action: a })}
                    >
                      {actionTitle(a)}
                    </DropdownMenuItem>
                  ))}
                  {unavailable.map(([kind, types]) => (
                    <DropdownMenuItem key={kind} isDisabled onAction={() => undefined}>
                      {onlyForWords(kind, types)}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuItem
                    isDisabled={stepLimit !== null}
                    onAction={() => ops.addStep({ kind: 'wait' })}
                  >
                    {t('builder.step.wait', 'Wait for a time')}
                  </DropdownMenuItem>
                  {anchorOptions(lookups).length > 0 ? (
                    <DropdownMenuItem
                      isDisabled={stepLimit !== null}
                      onAction={() => ops.addStep({ kind: 'wait_anchor' })}
                    >
                      {t('builder.step.waitUntil', 'Wait until a date')}
                    </DropdownMenuItem>
                  ) : null}
                  {events.length > 0 ? (
                    <DropdownMenuItem
                      isDisabled={stepLimit !== null}
                      onAction={() => ops.addStep({ kind: 'wait_event' })}
                    >
                      {t('builder.step.waitEvent', 'Wait for something to happen')}
                    </DropdownMenuItem>
                  ) : null}
                  {/* "Continue only if ...": a condition between steps; only the kinds that fit this record are offered */}
                  {conditionTypes
                    .filter((c) => c.id !== 'visit')
                    .map((c) => (
                      <DropdownMenuItem
                        key={c.id}
                        isDisabled={stepLimit !== null}
                        onAction={() => ops.addStep({ kind: 'condition', condition: c.id })}
                      >
                        {continueWords[c.id]}
                      </DropdownMenuItem>
                    ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {stepLimit ? (
              <p id={stepHint} className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                {limitWords(stepLimit, limits)}
              </p>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}
