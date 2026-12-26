// The sheet that adds or changes one rule: "when this happens, send this name to the platform" (M16-12b). A change sends only the
// fields the person changed, with the version they started from; after a 412 what was typed stays and the next save carries the
// newest version. The name is typed or picked from the usual ones and is never refused: a name a platform may not know, or that
// looks personal, gets a note in the list after the save (the server's `warnings`), never a stop.
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { fieldMessage } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { entityLabel } from '@/nav/labels';
import { SelectField } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { useStages } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { QUIET } from './parts';
import { addRule, changeRule, ROOT, useAdWrite } from './results-data';
import {
  type AdRule,
  bodyOfRule,
  checkRule,
  EVENTS,
  emptyRule,
  mergeReloaded,
  needsStage,
  type PlatformKey,
  patchOfRule,
  type RuleEvent,
  type RuleProblem,
  type RuleValues,
  usualNames,
  valuesOfRule,
  WHATSAPP_EVENTS,
} from './results-rules';
import {
  channelName,
  eventHelp,
  eventName,
  fieldWords,
  platformName,
  whatsappEventsWhy,
  whatsappKeptEvent,
} from './results-words';

type Create = components['schemas']['AdResultRuleCreate'];
type Change = components['schemas']['AdResultRuleChange'];

const problemWords = (field: string, code: RuleProblem): string =>
  fieldWords(field, code) ?? fieldMessage('required');

const FIELDS = [
  'event',
  'stage_id',
  'channel',
  'target',
  'wait_minutes',
  'value_mode',
  'value_amount',
  'currency',
];

export function RuleForm({
  platform,
  row,
  gone = false,
  onClose,
  onSaved,
}: {
  platform: PlatformKey;
  /** the rule as it was when the sheet opened (its version moves on only after Reload); none: add */
  row?: AdRule;
  /** somebody removed the rule since the sheet opened */
  gone?: boolean;
  onClose: () => void;
  onSaved: (created: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const groupId = useId();
  const stages = useStages();
  const [base, setBase] = useState<RuleValues>(row ? valuesOfRule(row) : emptyRule());
  const [version, setVersion] = useState(row?.version);
  const [values, setValues] = useState<RuleValues>(base);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const write = useAdWrite<Create | Change, AdRule>({
    ...(row ? { recordId: row.id } : {}),
    ...(version !== undefined ? { version } : {}),
    send: (body, h) => (row ? changeRule(row.id)(body as Change, h) : addRule(body as Create, h)),
    place: (f) => (FIELDS.includes(f) ? f : null),
    inSheet: true,
    gone: true,
  });
  const set = (change: Partial<RuleValues>) => setValues((v) => ({ ...v, ...change }));
  const meta = platform === 'meta';
  // Meta takes only "received" and "qualified" for WhatsApp leads: only those two are offered for that way (a rule saved earlier
  // keeps its own event in the list, so it can be read and changed)
  const events: readonly RuleEvent[] =
    meta && values.channel === 'whatsapp'
      ? WHATSAPP_EVENTS.includes(values.event)
        ? WHATSAPP_EVENTS
        : [...WHATSAPP_EVENTS, values.event]
      : EVENTS;
  const names = usualNames(platform, values.channel, values.event);
  const stage = stages.stages.find((s) => s.id === values.stageId);

  const submit = async () => {
    if (gone) return;
    const found = checkRule(values);
    setErrors(Object.fromEntries(Object.entries(found).map(([f, code]) => [f, problemWords(f, code)])));
    if (Object.keys(found).length > 0) return;
    const patch = row ? patchOfRule(values, base) : null;
    if (row && !patch) return onClose(); // nothing changed: nothing to send
    const saved = await write.submit(patch ?? bodyOfRule(platform, values));
    if (saved) {
      onSaved(!row);
      onClose();
    } else void write.refresh();
  };

  const reload = async () => {
    if (!row) return;
    await write.refresh();
    const latest = queryClient.getQueryData<AdRule[]>([ROOT, 'rules'])?.find((r) => r.id === row.id);
    if (!latest) return; // gone: the note above the form says it
    const fresh = valuesOfRule(latest);
    setValues((typed) => mergeReloaded(typed, base, fresh));
    setBase(fresh);
    setVersion(latest.version);
    write.reset();
  };

  return (
    <SheetForm
      write={write}
      saveOff={gone}
      submitLabel={row ? t('form.save', 'Save changes') : t('ads.results.rule.add', 'Add rule')}
      pendingLabel={row ? t('form.saving', 'Saving…') : t('ads.results.rule.adding', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      {gone ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {t('ads.results.rule.gone', 'Somebody removed this rule. Close this and read the list again.')}
        </p>
      ) : null}
      <SelectField
        name="event"
        label={t('ads.results.rule.event', 'When this happens')}
        description={eventHelp(values.event)}
        value={values.event}
        options={events.map((e) => ({ id: e, label: eventName(e) }))}
        onChange={(v) =>
          set({ event: v as RuleEvent, ...(needsStage(v as RuleEvent) ? {} : { stageId: '' }) })
        }
        isRequired
        {...(errors.event ? { error: errors.event } : {})}
      />
      {needsStage(values.event) ? (
        <SelectField
          name="stage_id"
          label={t('ads.results.rule.stage', 'Stage')}
          value={stage ? stage.id : ''}
          options={stages.stages
            .filter((s) => !s.retired_at || s.id === values.stageId)
            .map((s) => ({
              id: s.id,
              label: s.retired_at
                ? t('ads.results.rule.stage.retired', '{name} (retired)', { name: s.label })
                : s.label,
            }))}
          onChange={(v) => set({ stageId: v })}
          isRequired
          placeholder={t('ads.results.rule.choose', 'Choose')}
          {...(errors.stage_id ? { error: errors.stage_id } : {})}
        />
      ) : null}
      {meta ? (
        <div className="flex flex-col gap-2">
          <span
            id={groupId}
            className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]"
          >
            {t('ads.results.rule.channel', 'For {leads} that came from', {
              leads: lower(entityLabel('inquiry', 'many')),
            })}
          </span>
          <RadioGroup
            aria-labelledby={groupId}
            aria-describedby={values.channel === 'whatsapp' ? `${groupId}-why` : undefined}
            value={values.channel}
            onChange={(v) => {
              const channel = v as RuleValues['channel'];
              // moving to WhatsApp with an event Meta does not take for it: start from "received"
              set({
                channel,
                ...(channel === 'whatsapp' && !WHATSAPP_EVENTS.includes(values.event)
                  ? { event: 'lead_received' as RuleEvent, stageId: '' }
                  : {}),
              });
            }}
            className="gap-2"
          >
            <Radio value="main">{channelName('main')}</Radio>
            <Radio value="whatsapp">{channelName('whatsapp')}</Radio>
          </RadioGroup>
          {values.channel === 'whatsapp' ? (
            <p id={`${groupId}-why`} className={QUIET} data-hint="whatsapp-events">
              {whatsappEventsWhy()}
              {WHATSAPP_EVENTS.includes(values.event) ? '' : ` ${whatsappKeptEvent(values.event)}`}
            </p>
          ) : null}
        </div>
      ) : null}
      <FormField
        name="target"
        label={
          meta
            ? t('ads.results.rule.target.meta', 'Send this event name to Meta')
            : t('ads.results.rule.target.google', 'Send to this Google conversion action')
        }
        description={t(
          'ads.results.rule.target.help',
          'Type it as the platform knows it. A name the platform may not know is only noted, never refused. Do not name a treatment, a condition or a customer.',
        )}
        value={values.target}
        onChange={(target) => set({ target })}
        isRequired
        validationBehavior="aria"
        {...(errors.target ? { error: errors.target } : {})}
      >
        <Input dir="ltr" autoComplete="off" spellCheck={false} autoCapitalize="off" />
      </FormField>
      {names.length > 0 ? (
        <fieldset className="m-0 -mt-2 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0">
          <legend className="sr-only">{t('ads.results.rule.usual', 'Usual names')}</legend>
          <span aria-hidden="true" className={QUIET}>
            {t('ads.results.rule.usual.say', 'Usual names:')}
          </span>
          {names.map((n) => (
            <Button key={n} size="sm" variant="outline" data-usual={n} onPress={() => set({ target: n })}>
              <bdi dir="ltr">{n}</bdi>
            </Button>
          ))}
        </fieldset>
      ) : null}
      <FormField
        name="wait_minutes"
        label={t('ads.results.rule.wait', 'Wait before sending (hours)')}
        description={t(
          'ads.results.rule.wait.help',
          'A quick correction is then never sent. Up to 144 hours. 24 is usual.',
        )}
        value={values.wait}
        onChange={(wait) => set({ wait })}
        isRequired
        validationBehavior="aria"
        {...(errors.wait_minutes ? { error: errors.wait_minutes } : {})}
      >
        <Input dir="ltr" inputMode="decimal" autoComplete="off" />
      </FormField>
      <div className="flex flex-col gap-2">
        <span
          id={`${groupId}-value`}
          className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]"
        >
          {t('ads.results.rule.value', 'Value sent with it')}
        </span>
        <RadioGroup
          aria-labelledby={`${groupId}-value`}
          value={values.valueMode}
          onChange={(v) => set({ valueMode: v as RuleValues['valueMode'] })}
          className="gap-2"
        >
          <Radio value="none">{t('ads.results.rule.value.none', 'No value')}</Radio>
          <Radio value="fixed">{t('ads.results.rule.value.fixed', 'The same value every time')}</Radio>
          {base.valueMode === 'field' ? (
            <Radio value="field">
              {t('ads.results.rule.value.field', 'A number field of the {lead} (set up outside this page)', {
                lead: lower(entityLabel('inquiry', 'one')),
              })}
            </Radio>
          ) : null}
        </RadioGroup>
      </div>
      {values.valueMode === 'fixed' ? (
        <FormField
          name="value_amount"
          label={t('ads.results.rule.amount', 'Value')}
          value={values.valueAmount}
          onChange={(valueAmount) => set({ valueAmount })}
          isRequired
          validationBehavior="aria"
          {...(errors.value_amount ? { error: errors.value_amount } : {})}
        >
          <Input dir="ltr" inputMode="decimal" autoComplete="off" />
        </FormField>
      ) : null}
      {values.valueMode !== 'none' ? (
        <FormField
          name="currency"
          label={t('ads.results.rule.currency', 'Currency')}
          description={t('ads.results.rule.currency.help', 'Three letters, for example AED or INR.')}
          value={values.currency}
          onChange={(currency) => set({ currency })}
          isRequired
          validationBehavior="aria"
          {...(errors.currency ? { error: errors.currency } : {})}
        >
          <Input dir="ltr" autoComplete="off" maxLength={3} autoCapitalize="characters" />
        </FormField>
      ) : null}
      <p className={QUIET}>
        {t('ads.results.rule.platform', 'This rule sends to {platform} only.', {
          platform: platformName(platform),
        })}
      </p>
    </SheetForm>
  );
}
