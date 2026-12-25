// The step editor and the publish dialog of one automation (M6-17).
//
// What it is built on:
//   * The CATALOGUE decides what can be added (/v1/workflow-catalogue): the actions a module registered, the guards,
//     and the platform's own safety caps. Nothing is offered that the server would refuse, and no step takes free
//     text: every control picks a code, a number or an id (PADR-051 `05d`).
//   * Order is changed with buttons, never by dragging only: "Move up" and "Move down" work from the keyboard, focus
//     stays on the button that moved the step, and one polite announcement says where the step landed. The steps are
//     a real ordered list (<ol>), so a screen reader reads "3 of 5" without the page saying it twice.
//   * A step this version does not understand is shown as such and written back unchanged (automations-steps.ts).
//   * A refusal from the server is shown in words (definitionErrorWords), with the field and code it came from.
//
// Not built here, on purpose: a condition on a custom field. Picking one needs the field catalogue and the operators
// that fit each type (M6-04's own screen half). An automation that already has one keeps it and says so.
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { RecordSection } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { entityLabel } from '@/nav/labels';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { SelectField } from '@/records/form-fields';
import { useRoles } from '@/records/roles';
import { lower, t } from '@/records/t';
import { bookingWord } from './attention-words';
import {
  alsoKeys,
  type Catalogue,
  publishWorkflow,
  type RefusedField,
  saveDraft,
  useAutomationWrite,
  useCatalogue,
  useContactTagList,
  type Workflow,
} from './automations-data';
import {
  type ActionStep,
  APPROVED_VARIABLE_FIELDS,
  actionKindOf,
  DAY_MS,
  definitionErrorWords,
  draftBody,
  EDITABLE_ACTIONS,
  type EditorStep,
  guardWords,
  HOUR_MS,
  hasSetups,
  isFieldCondition,
  MESSAGE_CATEGORIES,
  moveStep,
  type NewStepKind,
  NOTICES,
  newStep,
  noticeWords,
  permissionsWords,
  RECIPIENT_SETS,
  readSteps,
  removeStep,
  replaceStep,
  type SummaryNames,
  stepLine,
  TAG_OPERATIONS,
  TASK_TYPES,
  taskTypeWords,
  variableWords,
  writeSteps,
} from './automations-steps';
import { actionWord } from './automations-words';
import { TemplateFields } from './template-fields';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const CARD = 'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4';

/* ---- the names the summary needs ---- */

function useSummaryNames(): SummaryNames {
  const roles = useRoles();
  const tags = useContactTagList();
  return useMemo(() => {
    const roleById = new Map((roles.data?.data ?? []).map((r) => [r.id, r.name]));
    const tagById = new Map((tags.data ?? []).map((g) => [g.id, g.label]));
    return { roleName: (id) => roleById.get(id), tagLabel: (id) => tagById.get(id) };
  }, [roles.data, tags.data]);
}

/* ---- the controls of one step ---- */

function WaitControls({
  step,
  onChange,
}: {
  step: Extract<EditorStep, { type: 'wait_anchor' }>;
  onChange: (s: EditorStep) => void;
}) {
  const unit = Math.abs(step.offsetMs) % DAY_MS === 0 ? 'days' : 'hours';
  const size = String(Math.round(Math.abs(step.offsetMs) / (unit === 'days' ? DAY_MS : HOUR_MS)));
  const set = (nextSize: string, nextUnit: string, side: string) => {
    const n = Math.max(0, Math.min(365, Number(nextSize) || 0));
    const ms = n * (nextUnit === 'days' ? DAY_MS : HOUR_MS);
    onChange({ ...step, offsetMs: side === 'before' ? -ms : ms });
  };
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <FormField
        name={`${step.id}.size`}
        label={t('automations.edit.wait.size', 'How long')}
        value={size}
        onChange={(v) => set(v, unit, step.offsetMs < 0 ? 'before' : 'after')}
        inputMode="numeric"
        validationBehavior="aria"
      >
        <Input />
      </FormField>
      <SelectField
        name={`${step.id}.unit`}
        label={t('automations.edit.wait.unit', 'Hours or days')}
        value={unit}
        options={[
          { id: 'hours', label: t('automations.edit.wait.hours', 'Hours') },
          { id: 'days', label: t('automations.edit.wait.days', 'Days') },
        ]}
        onChange={(v) => set(size, v, step.offsetMs < 0 ? 'before' : 'after')}
      />
      <SelectField
        name={`${step.id}.side`}
        label={t('automations.edit.wait.side', 'Before or after the {booking}', { booking: bookingWord() })}
        value={step.offsetMs < 0 ? 'before' : 'after'}
        options={[
          {
            id: 'before',
            label: t('automations.edit.wait.before', 'Before the {booking} starts', {
              booking: bookingWord(),
            }),
          },
          {
            id: 'after',
            label: t('automations.edit.wait.after', 'After the {booking} starts', { booking: bookingWord() }),
          },
        ]}
        onChange={(v) => set(size, unit, v)}
      />
    </div>
  );
}

function TagConditionControls({
  step,
  onChange,
}: {
  step: Extract<EditorStep, { type: 'condition'; kind: 'contact_tag' }>;
  onChange: (s: EditorStep) => void;
}) {
  const tags = useContactTagList();
  const options = (tags.data ?? []).map((g) => ({
    id: g.id,
    label: g.retired ? t('automations.edit.tag.retired', '{label} (retired)', { label: g.label }) : g.label,
  }));
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <SelectField
        name={`${step.id}.tag`}
        label={t('automations.edit.tag.label', 'Tag')}
        description={
          options.length === 0
            ? t('automations.edit.tag.none', 'Your workspace has no tags yet. Add one under Tags first.')
            : undefined
        }
        value={step.tag}
        options={options}
        onChange={(v) => onChange({ ...step, tag: v })}
        placeholder={t('automations.edit.tag.pick', 'Pick a tag')}
      />
      <SelectField
        name={`${step.id}.has`}
        label={t('automations.edit.tag.has', 'Carry on when')}
        value={step.has ? 'has' : 'has_not'}
        options={[
          { id: 'has', label: t('automations.edit.tag.hasIt', 'The person has this tag') },
          {
            id: 'has_not',
            label: t('automations.edit.tag.hasNotIt', 'The person does not have this tag'),
          },
        ]}
        onChange={(v) => onChange({ ...step, has: v === 'has' })}
      />
    </div>
  );
}

function HoursConditionControls({
  step,
  onChange,
}: {
  step: Extract<EditorStep, { type: 'condition'; kind: 'business_hours' }>;
  onChange: (s: EditorStep) => void;
}) {
  return (
    <SelectField
      name={`${step.id}.when`}
      label={t('automations.edit.hours.label', 'Carry on while the Location is')}
      value={step.when}
      options={[
        { id: 'open', label: t('automations.edit.hours.open', 'Open') },
        { id: 'closed', label: t('automations.edit.hours.closed', 'Closed') },
      ]}
      onChange={(v) => onChange({ ...step, when: v === 'closed' ? 'closed' : 'open' })}
    />
  );
}

/** The parameters of an action, with one control per parameter the action takes. */
function ActionParams({ step, onChange }: { step: ActionStep; onChange: (s: EditorStep) => void }) {
  const roles = useRoles();
  const tags = useContactTagList();
  const setParam = (key: string, value: string | undefined) => {
    const params = { ...step.params };
    if (value === undefined || value === '') delete params[key];
    else params[key] = value;
    onChange({ ...step, params });
  };
  if (step.action === 'assign') {
    return (
      <SelectField
        name={`${step.id}.role_id`}
        label={t('automations.edit.assign.role', 'Role to give it to')}
        value={step.params.role_id ?? ''}
        options={(roles.data?.data ?? []).map((r) => ({ id: r.id, label: r.name }))}
        onChange={(v) => setParam('role_id', v)}
        placeholder={t('automations.edit.assign.pick', 'Pick a role')}
      />
    );
  }
  if (step.action === 'tag_or_list') {
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          name={`${step.id}.op`}
          label={t('automations.edit.tagStep.op', 'Add or take off')}
          value={step.params.op ?? 'add'}
          options={TAG_OPERATIONS.map((o) => ({
            id: o,
            label:
              o === 'add'
                ? t('automations.edit.tagStep.add', 'Put the tag on')
                : t('automations.edit.tagStep.remove', 'Take the tag off'),
          }))}
          onChange={(v) => setParam('op', v)}
        />
        <SelectField
          name={`${step.id}.tag_id`}
          label={t('automations.edit.tag.label', 'Tag')}
          value={step.params.tag_id ?? ''}
          options={(tags.data ?? []).map((g) => ({
            id: g.id,
            label: g.retired
              ? t('automations.edit.tag.retired', '{label} (retired)', { label: g.label })
              : g.label,
          }))}
          onChange={(v) => setParam('tag_id', v)}
          placeholder={t('automations.edit.tag.pick', 'Pick a tag')}
        />
      </div>
    );
  }
  if (step.action === 'create_task') {
    const current = step.params.type_code ?? '';
    const kinds: string[] = [...TASK_TYPES];
    // a kind an older automation already holds stays on the list, so opening the step never loses it
    if (current && !kinds.includes(current)) kinds.unshift(current);
    return (
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <SelectField
          name={`${step.id}.type_code`}
          label={t('automations.edit.task.type', 'Kind of {task}', {
            task: lower(entityLabel('task', 'one')),
          })}
          description={t(
            'automations.edit.task.typeHelp',
            'Until you pick one, staff get a plain follow-up.',
          )}
          value={current}
          options={kinds.map((k) => ({ id: k, label: taskTypeWords(k) }))}
          onChange={(v) => setParam('type_code', v)}
          placeholder={t('automations.edit.task.pick', 'Pick what staff should do')}
        />
        <FormField
          name={`${step.id}.due_in_hours`}
          label={t('automations.edit.task.due', 'Due in hours')}
          description={
            step.params.due_in_working_days !== undefined
              ? t(
                  'automations.edit.task.dueDaysKept',
                  'Due in {count} working days. That is kept as it is; hours cannot be added as well.',
                  { count: step.params.due_in_working_days },
                )
              : t('automations.edit.task.dueHelp', 'Leave it empty when there is no due time.')
          }
          value={step.params.due_in_hours ?? ''}
          onChange={(v) => setParam('due_in_hours', v)}
          inputMode="numeric"
          validationBehavior="aria"
        >
          <Input />
        </FormField>
      </div>
    );
  }
  if (step.action === 'notify_staff') {
    const current = step.params.notice ?? '';
    const notices: string[] = [...NOTICES];
    if (current && !notices.includes(current)) notices.unshift(current);
    return (
      <SelectField
        name={`${step.id}.notice`}
        label={t('automations.edit.notify.notice', 'Notice')}
        description={t('automations.edit.notify.help', 'What staff see as the title of the alert.')}
        value={current}
        options={notices.map((n) => ({ id: n, label: noticeWords(n) }))}
        onChange={(v) => setParam('notice', v)}
        placeholder={t('automations.edit.notify.pick', 'Pick a notice')}
      />
    );
  }
  if (step.action === 'send_message') return <MessageParams step={step} onChange={onChange} />;
  return null;
}

/**
 * A message step. The template and its language are chosen together from the provider's approved templates, and the
 * variables can be filled only from the four fields the platform approves, so no message here can carry anything a
 * template was not approved for.
 */
function MessageParams({ step, onChange }: { step: ActionStep; onChange: (s: EditorStep) => void }) {
  const setParam = (key: string, value: string | undefined) => {
    const params = { ...step.params };
    if (value === undefined || value === '') delete params[key];
    else params[key] = value;
    onChange({ ...step, params });
  };
  const variables = Object.entries(step.params).filter(([k]) => k.startsWith('var_'));
  return (
    <div className="flex flex-col gap-3">
      <TemplateFields
        category={step.params.category === 'marketing' ? 'marketing' : 'transactional'}
        name={`${step.id}.template`}
        template={step.params.template ?? ''}
        language={step.params.language ?? ''}
        onChange={(next) => {
          const params = { ...step.params };
          if (next.template) params.template = next.template;
          else delete params.template;
          if (next.language) params.language = next.language;
          else delete params.language;
          onChange({ ...step, params });
        }}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          name={`${step.id}.category`}
          label={t('automations.edit.message.category', 'What kind of message')}
          description={t(
            'automations.edit.message.categoryHelp',
            'About a {booking}: it is sent to anyone with a {booking}. Marketing: only to people who allow marketing.',
            { booking: bookingWord() },
          )}
          value={step.params.category ?? 'transactional'}
          options={MESSAGE_CATEGORIES.map((c) => ({
            id: c,
            label:
              c === 'transactional'
                ? t('automations.edit.message.transactional', 'About a {booking}', { booking: bookingWord() })
                : t('automations.edit.message.marketing', 'Marketing'),
          }))}
          onChange={(v) => {
            const params: Record<string, string> = { ...step.params, category: v };
            // confirm buttons never ride on a marketing message (the server refuses it too)
            if (v !== 'transactional') delete params.reply_buttons;
            onChange({ ...step, params });
          }}
        />
        <SelectField
          name={`${step.id}.recipients`}
          label={t('automations.edit.message.recipients', 'Who it goes to')}
          value={step.params.recipients ?? 'active'}
          options={RECIPIENT_SETS.map((r) => ({
            id: r,
            label:
              r === 'active'
                ? t('automations.edit.message.active', 'The people still booked')
                : r === 'cancelled'
                  ? t('automations.edit.message.cancelled', 'The people who cancelled')
                  : t('automations.edit.message.attended', 'The people who attended'),
          }))}
          onChange={(v) => setParam('recipients', v)}
        />
      </div>
      <Checkbox
        isSelected={step.params.reply_buttons === 'yes'}
        isDisabled={(step.params.category ?? 'transactional') !== 'transactional'}
        onChange={(on) => setParam('reply_buttons', on ? 'yes' : undefined)}
      >
        {t(
          'automations.edit.message.replyButtons',
          'Add Confirm and Need to change buttons (only on a message about a {booking})',
          { booking: bookingWord() },
        )}
      </Checkbox>
      {variables.length > 0 ? (
        <div className="flex flex-col gap-2">
          <p className={QUIET}>
            {t('automations.edit.message.variables', 'What the template is filled with')}
          </p>
          {variables.map(([k, v]) => (
            <SelectField
              key={k}
              name={`${step.id}.${k}`}
              label={t('automations.edit.message.variable', 'Value for {name}', {
                name: k.slice('var_'.length),
              })}
              value={v}
              options={APPROVED_VARIABLE_FIELDS.map((f) => ({ id: f, label: variableWords(f) }))}
              onChange={(next) => setParam(k, next)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/* ---- one step card ---- */

function StepCard({
  step,
  index,
  total,
  catalogue,
  names,
  onChange,
  onMove,
  onRemove,
}: {
  step: EditorStep;
  index: number;
  total: number;
  catalogue: Catalogue | undefined;
  names: SummaryNames;
  onChange: (s: EditorStep) => void;
  onMove: (delta: number, from: 'up' | 'down') => void;
  onRemove: () => void;
}) {
  const guards = catalogue?.guards ?? [];
  const actions = catalogue?.actions ?? [];
  return (
    <li className={`${CARD} flex flex-col gap-3`} data-step={step.id}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <p className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
            {t('automations.edit.stepOf', 'Step {n} of {total}', { n: index + 1, total })}
          </p>
          <p className="min-w-0 break-words font-medium text-[var(--color-ink)]">{stepLine(step, names)}</p>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            isDisabled={index === 0}
            data-move={`up-${step.id}`}
            onPress={() => onMove(-1, 'up')}
            aria-label={t('automations.edit.moveUp', 'Move step {n} up', { n: index + 1 })}
          >
            <Icon icon={ArrowUp} name="ArrowUp" className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            isDisabled={index === total - 1}
            data-move={`down-${step.id}`}
            onPress={() => onMove(1, 'down')}
            aria-label={t('automations.edit.moveDown', 'Move step {n} down', { n: index + 1 })}
          >
            <Icon icon={ArrowDown} name="ArrowDown" className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            data-remove={step.id}
            onPress={onRemove}
            aria-label={t('automations.edit.remove', 'Remove step {n}', { n: index + 1 })}
          >
            <Icon icon={Trash2} name="Trash2" className="size-4" />
          </Button>
        </div>
      </div>
      {step.type === 'raw' ? (
        <p className={QUIET}>
          {t(
            'automations.edit.rawStep',
            'This step cannot be changed here. It is kept exactly as it is and still runs. You can move it or remove it.',
          )}
        </p>
      ) : step.type === 'wait_anchor' ? (
        <WaitControls step={step} onChange={onChange} />
      ) : step.type === 'condition' && step.kind === 'business_hours' ? (
        <HoursConditionControls step={step} onChange={onChange} />
      ) : step.type === 'condition' && step.kind === 'contact_tag' ? (
        <TagConditionControls step={step} onChange={onChange} />
      ) : step.type === 'condition' ? (
        <p className={QUIET}>
          {t(
            'automations.edit.fieldCondition',
            'A condition on a field of the record. It is kept as it is; changing one is not possible on this screen yet.',
          )}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <SelectField
            name={`${step.id}.action`}
            label={t('automations.edit.action', 'What this step does')}
            value={step.action}
            options={[...new Set(actions.map((a) => a.kind))]
              .filter((k) => EDITABLE_ACTIONS.includes(k))
              .map((k) => ({ id: k, label: actionWord(k) }))}
            onChange={(v) =>
              // another action takes other parameters: the old ones would be refused, so they go
              onChange({ ...step, action: v, params: {} })
            }
          />
          <ActionParams step={step} onChange={onChange} />
          <fieldset className="flex flex-col gap-2">
            <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
              {t('automations.edit.guards', 'Checks before this step runs')}
            </legend>
            {guards.length === 0 ? (
              <p className={QUIET}>{t('automations.edit.noGuards', 'None available.')}</p>
            ) : null}
            {guards.map((g) => (
              <Checkbox
                key={g}
                isSelected={step.guards.includes(g)}
                onChange={(on) =>
                  onChange({
                    ...step,
                    guards: on ? [...step.guards, g] : step.guards.filter((x) => x !== g),
                  })
                }
              >
                {guardWords(g)}
              </Checkbox>
            ))}
          </fieldset>
        </div>
      )}
    </li>
  );
}

/* ---- the publish dialog ---- */

/** Every permission the steps need, from the catalogue: the same union the server checks before it publishes. */
export function permissionsNeeded(steps: readonly EditorStep[], catalogue: Catalogue | undefined): string[] {
  const needed = new Set<string>();
  for (const step of steps) {
    // a step this screen only keeps still runs, so the rights it needs count too
    const kind = actionKindOf(step);
    if (kind === undefined) continue;
    for (const a of catalogue?.actions ?? []) {
      if (a.kind === kind) for (const p of a.permissions) needed.add(p);
    }
  }
  return [...needed].sort();
}

function PublishDialog({
  workflow,
  steps,
  catalogue,
  open,
  onClose,
}: {
  workflow: Workflow;
  steps: readonly EditorStep[];
  catalogue: Catalogue | undefined;
  open: boolean;
  onClose: () => void;
}) {
  const [cancelInFlight, setCancelInFlight] = useState(false);
  const publish = useAutomationWrite({ call: publishWorkflow(workflow.id), also: alsoKeys(workflow.id) });
  const permissions = permissionsNeeded(steps, catalogue);
  const caps = catalogue?.caps;
  const fieldConditions = steps.filter(isFieldCondition).length;
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title={t('automations.publish.title', 'Turn this automation on?')}
      description={t(
        'automations.publish.description',
        'Publishing makes these steps the live version. From then on the automation acts by itself whenever its trigger happens.',
      )}
      confirmLabel={t('automations.publish.confirm', 'Publish and turn on')}
      pendingLabel={t('automations.publish.pending', 'Publishing')}
      write={publish}
      onConfirm={() =>
        void publish.submit({ cancel_in_flight: cancelInFlight }).then((done) => {
          if (done) {
            onClose();
            toast(t('automations.publish.done', 'Automation published'));
          }
        })
      }
    >
      <div className="flex flex-col gap-4 text-[length:var(--text-sm)]">
        <div>
          <p className="font-medium text-[var(--color-ink)]">
            {t('automations.publish.checks', 'What is checked before it goes live')}
          </p>
          <ul className="mt-1 flex list-disc flex-col gap-1 ps-5 text-[var(--color-muted)]">
            <li>
              {permissions.length === 0
                ? t('automations.publish.noPermissions', 'These steps need no extra permission.')
                : t('automations.publish.permissions', 'Publishing needs permission to {list}.', {
                    list: permissionsWords(permissions),
                  })}
            </li>
            <li>
              {fieldConditions === 0
                ? t('automations.publish.noFields', 'No condition reads a field of a record.')
                : t(
                    'automations.publish.fields',
                    'You must be able to read every field named in the {count, plural, one {# field condition} other {# field conditions}}.',
                    { count: fieldConditions },
                  )}
            </li>
            <li>{t('automations.publish.tags', 'Every tag a step names must still be in your list.')}</li>
            <li>
              {t(
                'automations.publish.loops',
                'It is refused if it could start another automation that starts this one again.',
              )}
            </li>
          </ul>
        </div>
        <div>
          <p className="font-medium text-[var(--color-ink)]">
            {t('automations.publish.limits', 'The limits it runs under')}
          </p>
          <ul className="mt-1 flex list-disc flex-col gap-1 ps-5 text-[var(--color-muted)]">
            <li>
              {caps
                ? t(
                    'automations.publish.breaker',
                    'For its first {days, plural, one {# day} other {# days}} it may act at most {cap, plural, one {# time} other {# times}} an hour. Past that it is paused by itself and you are told.',
                    { days: caps.new_workflow_days, cap: caps.breaker_fixed_cap_per_hour },
                  )
                : t(
                    'automations.publish.breakerUnknown',
                    'A safety limit pauses it if it acts far too often.',
                  )}
            </li>
            <li>
              {caps
                ? t(
                    'automations.publish.perConversation',
                    'One person gets at most {hour, plural, one {# marketing message} other {# marketing messages}} an hour from this automation, and at most {day, plural, one {# automated message} other {# automated messages}} a day from all of them together.',
                    {
                      hour: caps.per_conversation_per_hour_per_workflow,
                      day: caps.per_conversation_per_day,
                    },
                  )
                : t(
                    'automations.publish.perConversationUnknown',
                    'There is a limit on how many automated messages one person gets.',
                  )}
            </li>
          </ul>
        </div>
        {workflow.version > 0 ? (
          <Checkbox isSelected={cancelInFlight} onChange={setCancelInFlight}>
            {t(
              'automations.publish.cancelInFlight',
              'End the runs still waiting on the old version instead of letting them finish',
            )}
          </Checkbox>
        ) : null}
      </div>
    </ConfirmDialog>
  );
}

/* ---- the section on the page ---- */

export function StepsSection({ workflow }: { workflow: Workflow }) {
  const catalogue = useCatalogue();
  const names = useSummaryNames();
  const stored = workflow.draft?.definition ?? workflow.definition;
  const live = useMemo(() => readSteps(workflow.definition), [workflow.definition]);
  const draft = useMemo(() => readSteps(stored), [stored]);
  const [editing, setEditing] = useState(false);
  const [steps, setSteps] = useState<EditorStep[]>(draft);
  const [said, setSaid] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [addKind, setAddKind] = useState<NewStepKind>('action');
  const listId = useId();
  const container = useRef<HTMLOListElement>(null);
  const [refused, setRefused] = useState<RefusedField[]>([]);
  const save = useAutomationWrite({
    call: saveDraft(workflow.id),
    also: alsoKeys(workflow.id),
    onRefused: setRefused,
  });

  const system = workflow.system_type !== null;
  const archived = workflow.status === 'archived';
  /** Made of Setups: `steps` is empty here, and saving from this screen would throw the Setups away. */
  const inSetups = hasSetups(stored);
  const shown = editing ? steps : draft;
  const max = catalogue.data?.caps?.max_steps ?? 20;
  const firstAction =
    catalogue.data?.actions.find((a) => EDITABLE_ACTIONS.includes(a.kind))?.kind ?? 'create_task';

  const start = () => {
    setSteps(draft);
    setEditing(true);
  };
  /** The steps differ from what is saved: leaving now would throw something away. */
  const dirty = editing && JSON.stringify(writeSteps(steps)) !== JSON.stringify(writeSteps(draft));
  const stop = () => {
    setEditing(false);
    setRefused([]);
    save.reset();
    if (dirty) toast(t('automations.steps.discarded', 'Changes discarded'));
  };
  /**
   * Removing a step: focus goes to the remove button of the step that took its place, else of the one before it,
   * else to "Add step", so a keyboard user never lands on the page. The same fallback as moving a step.
   */
  const remove = (index: number) => {
    const next = steps[index + 1]?.id ?? steps[index - 1]?.id;
    setSteps((cur) => removeStep(cur, index));
    setSaid(t('automations.edit.removed', 'Step removed'));
    requestAnimationFrame(() => {
      const root = container.current;
      const target = next ? root?.querySelector<HTMLElement>(`[data-remove="${next}"]`) : null;
      (target ?? document.querySelector<HTMLElement>('[data-add-step]'))?.focus();
    });
  };
  /** Moving a step: the list is reordered, focus returns to the same button, and one line says where it landed. */
  const move = (index: number, delta: number, side: 'up' | 'down') => {
    const step = steps[index];
    if (!step) return;
    const next = moveStep(steps, index, delta);
    setSteps(next);
    setSaid(
      t('automations.edit.moved', 'Step moved to {n} of {total}', {
        n: index + delta + 1,
        total: next.length,
      }),
    );
    requestAnimationFrame(() => {
      const root = container.current;
      if (!root) return;
      // The step keeps the button that moved it. At the end of the list that button is disabled (it cannot move
      // further), so focus goes to the other direction's button of the SAME step: it never falls back to the page.
      const same = root.querySelector<HTMLButtonElement>(`[data-move="${side}-${step.id}"]`);
      const other = root.querySelector<HTMLButtonElement>(
        `[data-move="${side === 'up' ? 'down' : 'up'}-${step.id}"]`,
      );
      (same && !same.disabled ? same : other)?.focus();
    });
  };

  return (
    <RecordSection
      stacked
      title={t('automations.steps.title', 'What it does, step by step')}
      description={
        editing
          ? t(
              'automations.steps.editing',
              'Changes are saved as a draft first. Nothing changes for {people} until you publish.',
              { people: lower(entityLabel('contact', 'many')) },
            )
          : t(
              'automations.steps.reading',
              'In order, from the top. Each step is built from the parts the platform offers.',
            )
      }
      action={
        system || archived ? null : editing ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" onPress={stop}>
              {dirty
                ? t('automations.steps.discard', 'Discard changes')
                : t('automations.steps.cancel', 'Stop editing')}
            </Button>
            <Button
              isPending={save.pending}
              onPress={() =>
                void save.submit(draftBody(workflow, steps)).then((done) => {
                  if (done) {
                    setEditing(false);
                    toast(t('automations.steps.saved', 'Draft saved'));
                  }
                })
              }
            >
              {t('automations.steps.save', 'Save draft')}
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {inSetups ? null : (
              <Button variant="outline" onPress={start}>
                {t('automations.steps.edit', 'Change what it does')}
              </Button>
            )}
            {!inSetups && (workflow.has_draft || workflow.version === 0) ? (
              <Button onPress={() => setPublishing(true)}>{t('automations.steps.publish', 'Publish')}</Button>
            ) : null}
          </div>
        )
      }
    >
      {system ? (
        <p className={QUIET}>
          {t(
            'automations.steps.systemNote',
            'This automation belongs to the platform. Its steps are shown here so you can read them; they are changed on the Standard messages page.',
          )}
        </p>
      ) : null}
      {refused.length > 0 ? (
        <ul
          role="alert"
          className="flex flex-col gap-1 text-[length:var(--text-sm)] text-[var(--color-danger)]"
        >
          {refused.map((e) => (
            <li key={`${e.field}-${e.code}`}>{definitionErrorWords(e.field, e.code)}</li>
          ))}
        </ul>
      ) : save.message ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {save.message}
        </p>
      ) : null}
      <p aria-live="polite" role="status" className="sr-only">
        {said}
      </p>
      {inSetups ? (
        <p className={QUIET}>
          {t(
            'automations.steps.setups',
            'This automation is made of Setups, which this screen cannot show yet. It is kept exactly as it is; it cannot be changed here.',
          )}
        </p>
      ) : shown.length === 0 ? (
        <p className={QUIET}>{t('automations.steps.none', 'It has no steps yet.')}</p>
      ) : (
        <ol id={listId} ref={container} className="flex flex-col gap-3">
          {shown.map((step, index) =>
            editing ? (
              <StepCard
                key={step.id}
                step={step}
                index={index}
                total={shown.length}
                catalogue={catalogue.data}
                names={names}
                onChange={(s) => setSteps((cur) => replaceStep(cur, index, s))}
                onMove={(delta, side) => move(index, delta, side)}
                onRemove={() => remove(index)}
              />
            ) : (
              <li key={step.id} className={`${CARD} flex flex-col gap-1`}>
                <p className="text-[length:var(--text-xs)] text-[var(--color-muted)]">
                  {t('automations.edit.stepOf', 'Step {n} of {total}', { n: index + 1, total: shown.length })}
                </p>
                <p className="min-w-0 break-words text-[var(--color-ink)]">{stepLine(step, names)}</p>
                {step.type === 'raw' ? (
                  <p className={QUIET}>
                    {t(
                      'automations.read.rawStep',
                      'Its details are kept and still run, but this screen cannot show them.',
                    )}
                  </p>
                ) : null}
              </li>
            ),
          )}
        </ol>
      )}
      {editing ? (
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-64">
            <SelectField
              name="add_step"
              label={t('automations.edit.addKind', 'Kind of step to add')}
              value={addKind}
              options={[
                { id: 'action', label: t('automations.edit.add.action', 'Do something') },
                {
                  id: 'wait',
                  label: t('automations.edit.add.wait', 'Wait until a time around the {booking}', {
                    booking: bookingWord(),
                  }),
                },
                {
                  id: 'business_hours',
                  label: t('automations.edit.add.hours', 'Only when the Location is open'),
                },
                { id: 'contact_tag', label: t('automations.edit.add.tag', 'Only for people with a tag') },
              ]}
              onChange={(v) => setAddKind(v as NewStepKind)}
            />
          </div>
          <Button
            variant="outline"
            data-add-step=""
            isDisabled={steps.length >= max}
            onPress={() => {
              const step = newStep(addKind, steps, firstAction);
              setSteps((cur) => [...cur, step]);
              setSaid(t('automations.edit.added', 'Step added at {n}', { n: steps.length + 1 }));
            }}
          >
            <Icon icon={Plus} name="Plus" className="size-4" />
            {t('automations.edit.add', 'Add step')}
          </Button>
          {steps.length >= max ? (
            <p className={QUIET}>
              {t(
                'automations.edit.full',
                'An automation can have at most {max, plural, one {# step} other {# steps}}.',
                { max },
              )}
            </p>
          ) : null}
        </div>
      ) : null}
      {!editing && workflow.has_draft ? (
        <p className={QUIET}>
          {t(
            'automations.steps.draftNote',
            'These are the unpublished changes. The live version still has {count, plural, one {# step} other {# steps}}.',
            { count: live.length },
          )}
        </p>
      ) : null}
      <PublishDialog
        workflow={workflow}
        steps={shown}
        catalogue={catalogue.data}
        open={publishing}
        onClose={() => setPublishing(false)}
      />
    </RecordSection>
  );
}
