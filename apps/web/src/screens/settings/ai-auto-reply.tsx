// Settings > AI assistant > the business switch and the automatic reply (M15-IX group C, PADR-110 points 8 and 11). Every field of
// GET /v1/ai/settings is here with help in plain words, and PUT /v1/ai/settings saves them. A warning (AI off for the platform, no
// instructions, a built-in word list switched off...) is shown after a save and never blocks it: the business goes on (owner, 2026-12-23).
// Hours are in the time zone of the Location the chat belongs to. The texts typed here are the business's own settings, not customer data.
import { i18n } from '@lingui/core';
import { type FormEvent, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useLeaveGuard } from '@/lib/use-leave-guard';
import { t } from '@/records/t';
import { HEADING, PANEL, QUIET } from '../ads/parts';
import {
  type AiSettings,
  type AiSettingsChange,
  type AiSetup,
  type Provider,
  saveJob,
  saveSettings,
} from './ai-data';
import { ProviderModel } from './ai-jobs';
import { AiQuestion } from './ai-question';
import { useAiRun } from './ai-run';
import { Warnings } from './ai-warnings';

const ERROR = 'text-[length:var(--text-sm)] text-[color:var(--color-danger)]';
const lines = (a: readonly string[]): string => a.join('\n');
const unlines = (s: string): string[] =>
  s
    .split('\n')
    .map((x) => x.trim())
    .filter((x) => x !== '');

/** Minutes of the day as "HH:MM" for a time box; 1440 (the end of the day) is "00:00". */
const clock = (m: number): string => {
  const x = m % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
};
const minutes = (v: string, end: boolean): number | null => {
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]) * 60 + Number(m[2]);
  return end && n === 0 ? 1440 : n;
};
/** Monday is 1 (the API's day numbers); January 1st 2024 was a Monday. */
const dayName = (d: number): string =>
  new Intl.DateTimeFormat(i18n.locale || undefined, { weekday: 'long', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2024, 0, d)),
  );

interface Draft {
  autoOn: boolean;
  provider: Provider | null;
  model: string;
  when: AiSettings['auto_reply_when'];
  mode: AiSettings['hours_mode'];
  start: string;
  end: string;
  days: number[];
  capHour: string;
  capDay: string;
  maxLen: string;
  instructions: string;
  knowledge: string;
  links: string;
  emails: string;
  urgent: string;
  urgentDefaults: boolean;
  handoff: string;
  handoffDefaults: boolean;
  forbidden: string;
  disclosure: boolean;
  disclosureText: string;
}

const toDraft = (s: AiSettings, job: AiSetup['jobs'][number] | undefined): Draft => ({
  autoOn: s.auto_reply_enabled,
  provider: job?.provider ?? null,
  model: job?.model ?? '',
  when: s.auto_reply_when,
  mode: s.hours_mode,
  start: clock(s.hours_start),
  end: clock(s.hours_end),
  days: s.hours_days,
  capHour: String(s.reply_cap_per_hour),
  capDay: String(s.reply_cap_per_day),
  maxLen: String(s.reply_max_length),
  instructions: s.instructions,
  knowledge: s.knowledge,
  links: lines(s.link_hosts),
  emails: lines(s.allowed_emails),
  urgent: lines(s.urgent_words),
  urgentDefaults: s.urgent_include_defaults,
  handoff: lines(s.handoff_words),
  handoffDefaults: s.handoff_include_defaults,
  forbidden: lines(s.forbidden_words),
  disclosure: s.disclosure,
  disclosureText: s.disclosure_text ?? '',
});

/** The body of the save, or null when a box holds something that is not a whole number or a time. */
function toChange(d: Draft): AiSettingsChange | null {
  const whole = (v: string) => (/^\d{1,5}$/.test(v.trim()) ? Number(v) : null);
  const [hour, day, len] = [whole(d.capHour), whole(d.capDay), whole(d.maxLen)];
  const [from, until] = [minutes(d.start, false), minutes(d.end, true)];
  if (hour === null || day === null || len === null || from === null || until === null) return null;
  return {
    auto_reply_enabled: d.autoOn,
    auto_reply_when: d.when,
    hours_mode: d.mode,
    hours_start: from,
    hours_end: until,
    hours_days: d.days.length > 0 ? [...d.days].sort() : [1, 2, 3, 4, 5, 6, 7],
    reply_cap_per_hour: hour,
    reply_cap_per_day: day,
    reply_max_length: len,
    instructions: d.instructions,
    knowledge: d.knowledge,
    link_hosts: unlines(d.links),
    allowed_emails: unlines(d.emails),
    urgent_words: unlines(d.urgent),
    urgent_include_defaults: d.urgentDefaults,
    handoff_words: unlines(d.handoff),
    handoff_include_defaults: d.handoffDefaults,
    forbidden_words: unlines(d.forbidden),
    disclosure: d.disclosure,
    disclosure_text: d.disclosureText.trim() === '' ? null : d.disclosureText.trim(),
  };
}

/** What "changed" is measured by: the draft with its days in order. */
const fingerprint = (d: Draft): string => JSON.stringify({ ...d, days: [...d.days].sort() });

function Area({
  label,
  help,
  value,
  onChange,
  max,
  rows = 3,
  isDisabled,
}: {
  label: string;
  help: string;
  value: string;
  onChange: (v: string) => void;
  max?: number;
  rows?: number;
  isDisabled: boolean;
}) {
  return (
    <Field
      label={label}
      description={help}
      value={value}
      onChange={onChange}
      isDisabled={isDisabled}
      {...(max ? { maxLength: max } : {})}
    >
      <Textarea dir="auto" rows={rows} />
    </Field>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 border-t border-[var(--color-line)] p-0 pt-4">
      <legend className={`${HEADING} float-start w-full pb-2`}>{title}</legend>
      {children}
    </fieldset>
  );
}

/** The business's own AI switch: off stops every AI call of the business (the inbox actions and the automatic reply). */
export function BusinessSwitch({ settings }: { settings: AiSettings }) {
  const { busy, message, run } = useAiRun();
  return (
    <section aria-labelledby="ai-business-h" className={`${PANEL} flex flex-col gap-2`} data-part="business">
      <h2 id="ai-business-h" className={HEADING}>
        {t('ai.business.title', 'AI for this business')}
      </h2>
      <Switch
        isSelected={settings.ai_enabled}
        isDisabled={busy}
        aria-describedby="ai-business-help"
        onChange={(on) =>
          void run(() => saveSettings({ ai_enabled: on })).then((done) => {
            if (done)
              toast(
                on
                  ? t('ai.business.on', 'AI is on for this business.')
                  : t('ai.business.off', 'AI is off. Nothing is sent to an AI provider.'),
              );
          })
        }
      >
        {t('ai.business.label', 'Use AI in this business')}
      </Switch>
      <p id="ai-business-help" className={`${QUIET} ps-11`}>
        {t(
          'ai.business.help',
          'The master switch. Saves at once. Off stops every AI job at once, including automatic replies. Each job also needs its own switch below.',
        )}
      </p>
      {message ? (
        <p role="alert" className={ERROR}>
          {message}
        </p>
      ) : null}
    </section>
  );
}

export function AutoReplyPanel({ setup }: { setup: AiSetup }) {
  const settings = setup.settings;
  const job = setup.jobs.find((j) => j.job === 'auto_reply');
  const [d, setD] = useState<Draft>(() => toDraft(settings, job));
  // what the server holds as far as this page knows: the page's own saves move it, so "not saved" follows what was saved here
  const base = useRef<Draft>(d);
  const jobBase = useRef({
    provider: job?.provider ?? null,
    model: job?.model ?? '',
    enabled: job?.enabled ?? false,
  });
  const extra = useRef<string[]>([]);
  const [fresh, setFresh] = useState<string[] | null>(null);
  const [local, setLocal] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const { busy, message, run } = useAiRun();
  const dirty = fingerprint(d) !== fingerprint(base.current);
  const guard = useLeaveGuard(dirty);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => {
    setFresh(null);
    setLocal(null);
    setD((x) => ({ ...x, [k]: v }));
  };
  /** Off to on: the AI will answer customers by itself, so the page asks first (and says what happens). */
  const turningOn = d.autoOn && !(base.current.autoOn && jobBase.current.enabled);
  const save = async () => {
    const body = toChange(d);
    if (!body || busy) return;
    const sent = d;
    const jobBody =
      sent.provider !== null && sent.model !== ''
        ? { provider: sent.provider, model: sent.model, enabled: sent.autoOn }
        : null;
    const changedJob =
      jobBody !== null &&
      (jobBody.provider !== jobBase.current.provider ||
        jobBody.model !== jobBase.current.model ||
        jobBody.enabled !== jobBase.current.enabled);
    const done = await run(async () => {
      const r = await saveSettings(body);
      extra.current = [];
      if (!r.response.ok || !jobBody || !changedJob) return r;
      const j = await saveJob('auto_reply', jobBody);
      if (!j.response.ok) return j as unknown as typeof r;
      extra.current = j.data?.warnings ?? [];
      return r;
    });
    if (!done) return;
    base.current = sent;
    if (jobBody) jobBase.current = jobBody;
    setFresh([...new Set([...(done.data?.warnings ?? []), ...extra.current])]);
    toast(t('ai.auto.saved', 'Saved.'));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!toChange(d)) {
      setLocal(t('ai.auto.numbers', 'The limits need whole numbers and the hours need a time like 09:00.'));
      return;
    }
    if (d.mode !== 'always' && d.days.length === 0) {
      setLocal(t('ai.auto.noDays', 'Choose at least one day'));
      return;
    }
    if (turningOn) setAsking(true);
    else void save();
  };
  const shown = fresh ?? [];
  const timed = d.mode !== 'always';
  const noModel = d.autoOn && (d.provider === null || d.model === '');
  return (
    <form
      onSubmit={submit}
      aria-labelledby="ai-auto-h"
      className={`${PANEL} flex flex-col gap-4`}
      data-part="auto-reply"
      noValidate
    >
      <div>
        <h2 id="ai-auto-h" className={HEADING}>
          {t('ai.auto.title', 'Automatic reply')}
        </h2>
        <p className={QUIET}>
          {t(
            'ai.auto.help',
            'The AI can answer a customer by itself. It answers only what your instructions and facts cover, and hands the chat to staff when it is unsure, when the message is urgent or when the customer asks for a person.',
          )}
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <Switch
          isSelected={d.autoOn}
          isDisabled={busy}
          onChange={(v) => set('autoOn', v)}
          aria-describedby="ai-auto-on-help"
        >
          {t('ai.auto.switch', 'Answer customers automatically')}
        </Switch>
        <p id="ai-auto-on-help" className={`${QUIET} ps-11`}>
          {t(
            'ai.auto.switch.help',
            'Off by default. It needs the AI switched on for the business, and a provider, a model and a key below. Applies when you press Save.',
          )}
        </p>
      </div>
      <ProviderModel
        setup={setup}
        provider={d.provider}
        model={d.model}
        busy={busy}
        onProvider={(next) => {
          setFresh(null);
          setLocal(null);
          setD((x) => ({ ...x, provider: next, model: next === x.provider ? x.model : '' }));
        }}
        onModel={(m) => set('model', m)}
      />
      {noModel ? (
        <p className={QUIET} data-part="auto-no-model">
          {t('ai.auto.noModel', 'Choose a provider and a model, or nothing is answered.')}
        </p>
      ) : null}
      <Select
        label={t('ai.auto.when', 'Which chats')}
        description={t(
          'ai.auto.when.help',
          'Answer only chats nobody has taken yet, or every chat including ones a person is handling.',
        )}
        selectedKey={d.when}
        isDisabled={busy}
        onSelectionChange={(k) => set('when', String(k) as Draft['when'])}
      >
        <SelectItem id="unassigned">{t('ai.auto.when.unassigned', 'Only chats nobody has taken')}</SelectItem>
        <SelectItem id="always">{t('ai.auto.when.always', 'Every chat')}</SelectItem>
      </Select>

      <Group title={t('ai.auto.hours', 'Hours')}>
        <Select
          label={t('ai.auto.hours.mode', 'When it answers')}
          description={t(
            'ai.auto.hours.help',
            'Use the hours to answer only when the team is closed, or only while it is open. Times are in the time zone of the chat’s Location.',
          )}
          selectedKey={d.mode}
          isDisabled={busy}
          onSelectionChange={(k) => set('mode', String(k) as Draft['mode'])}
        >
          <SelectItem id="always">{t('ai.auto.hours.always', 'At any time')}</SelectItem>
          <SelectItem id="outside">{t('ai.auto.hours.outside', 'Only outside these hours')}</SelectItem>
          <SelectItem id="within">{t('ai.auto.hours.within', 'Only within these hours')}</SelectItem>
        </Select>
        {timed ? (
          <>
            <div className="flex flex-wrap gap-3">
              <Field
                label={t('ai.auto.hours.from', 'From')}
                type="time"
                value={d.start}
                onChange={(v) => set('start', v)}
                isDisabled={busy}
                className="max-w-40"
              >
                <Input dir="ltr" />
              </Field>
              <Field
                label={t('ai.auto.hours.until', 'Until')}
                description={t('ai.auto.hours.midnight', '00:00 means the end of the day.')}
                type="time"
                value={d.end}
                onChange={(v) => set('end', v)}
                isDisabled={busy}
                className="max-w-40"
              >
                <Input dir="ltr" />
              </Field>
            </div>
            <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
              <legend className="pb-1 text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
                {t('ai.auto.hours.days', 'On these days')}
              </legend>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {[1, 2, 3, 4, 5, 6, 7].map((n) => (
                  <Checkbox
                    key={n}
                    isSelected={d.days.includes(n)}
                    isDisabled={busy}
                    onChange={(on) => set('days', on ? [...d.days, n] : d.days.filter((x) => x !== n))}
                  >
                    {dayName(n)}
                  </Checkbox>
                ))}
              </div>
            </fieldset>
          </>
        ) : null}
      </Group>

      <Group title={t('ai.auto.limits', 'Limits')}>
        <div className="flex flex-wrap gap-3">
          <Field
            label={t('ai.auto.capHour', 'Replies per chat per hour')}
            description={t('ai.auto.capHour.help', 'From 1 to 10.')}
            value={d.capHour}
            onChange={(v) => set('capHour', v)}
            isDisabled={busy}
            className="max-w-48"
          >
            <Input inputMode="numeric" dir="ltr" autoComplete="off" />
          </Field>
          <Field
            label={t('ai.auto.capDay', 'Replies per chat per day')}
            description={t('ai.auto.capDay.help', 'From 1 to 100.')}
            value={d.capDay}
            onChange={(v) => set('capDay', v)}
            isDisabled={busy}
            className="max-w-48"
          >
            <Input inputMode="numeric" dir="ltr" autoComplete="off" />
          </Field>
          <Field
            label={t('ai.auto.maxLen', 'Longest reply (characters)')}
            description={t('ai.auto.maxLen.help', 'From 1 to 4096. A longer answer is not sent.')}
            value={d.maxLen}
            onChange={(v) => set('maxLen', v)}
            isDisabled={busy}
            className="max-w-48"
          >
            <Input inputMode="numeric" dir="ltr" autoComplete="off" />
          </Field>
        </div>
      </Group>

      <Group title={t('ai.auto.knowledge', 'What it may say')}>
        <Area
          label={t('ai.auto.instructions', 'Instructions')}
          help={t(
            'ai.auto.instructions.help',
            'How it should behave: tone, language, what to do first. For example: be brief and polite, answer in the customer’s language.',
          )}
          value={d.instructions}
          onChange={(v) => set('instructions', v)}
          max={8000}
          rows={4}
          isDisabled={busy}
        />
        <Area
          label={t('ai.auto.facts', 'Facts')}
          help={t(
            'ai.auto.facts.help',
            'The only facts it may use: opening hours, prices, addresses, how to get there. It does not invent anything that is not written here.',
          )}
          value={d.knowledge}
          onChange={(v) => set('knowledge', v)}
          max={20000}
          rows={6}
          isDisabled={busy}
        />
        <Area
          label={t('ai.auto.links', 'Allowed websites')}
          help={t(
            'ai.auto.links.help',
            'One per line, like example.com. A reply may carry a link only to these websites. Leave empty for no links.',
          )}
          value={d.links}
          onChange={(v) => set('links', v)}
          isDisabled={busy}
        />
        <Area
          label={t('ai.auto.emails', 'Allowed e-mail addresses')}
          help={t(
            'ai.auto.emails.help',
            'One per line. A reply may name only these addresses (and the phone numbers of your Locations). Leave empty for none.',
          )}
          value={d.emails}
          onChange={(v) => set('emails', v)}
          isDisabled={busy}
        />
        <Area
          label={t('ai.auto.forbidden', 'Words never to use')}
          help={t(
            'ai.auto.forbidden.help',
            'One per line. A reply that contains one of these is not sent; staff get the chat instead.',
          )}
          value={d.forbidden}
          onChange={(v) => set('forbidden', v)}
          isDisabled={busy}
        />
      </Group>

      <Group title={t('ai.auto.handoff', 'Handing the chat to staff')}>
        <Area
          label={t('ai.auto.urgent', 'Your urgent words')}
          help={t(
            'ai.auto.urgent.help',
            'One per line. When a customer writes one of these, the AI stops, sends a short holding reply and leaves the chat to staff until a person writes.',
          )}
          value={d.urgent}
          onChange={(v) => set('urgent', v)}
          isDisabled={busy}
        />
        <Switch isSelected={d.urgentDefaults} isDisabled={busy} onChange={(v) => set('urgentDefaults', v)}>
          {t('ai.auto.urgentDefaults', 'Also use the built-in urgent words')}
        </Switch>
        <Area
          label={t('ai.auto.person', 'Your words for asking for a person')}
          help={t(
            'ai.auto.person.help',
            'One per line, like “speak to a person”. The AI hands the chat to staff at once when it sees one.',
          )}
          value={d.handoff}
          onChange={(v) => set('handoff', v)}
          isDisabled={busy}
        />
        <Switch isSelected={d.handoffDefaults} isDisabled={busy} onChange={(v) => set('handoffDefaults', v)}>
          {t('ai.auto.handoffDefaults', 'Also use the built-in words for asking for a person')}
        </Switch>
      </Group>

      <Group title={t('ai.auto.disclosure', 'Telling the customer')}>
        <Switch isSelected={d.disclosure} isDisabled={busy} onChange={(v) => set('disclosure', v)}>
          {t('ai.auto.disclosure.switch', 'Say that the reply comes from an automated assistant')}
        </Switch>
        <Field
          label={t('ai.auto.disclosure.text', 'Words before a reply')}
          description={t(
            'ai.auto.disclosure.help',
            'Put before every automatic reply. Leave empty to use “Automated assistant:”. Up to 100 characters.',
          )}
          value={d.disclosureText}
          onChange={(v) => set('disclosureText', v)}
          maxLength={100}
          isDisabled={busy || !d.disclosure}
        >
          <Input dir="auto" />
        </Field>
      </Group>

      <Warnings codes={shown} />
      {local || message ? (
        <p role="alert" className={ERROR}>
          {local ?? message}
        </p>
      ) : null}
      <div>
        <Button type="submit" isDisabled={busy}>
          {t('ai.auto.save', 'Save automatic reply')}
        </Button>
      </div>
      <AiQuestion
        open={asking}
        onClose={() => setAsking(false)}
        title={t('ai.auto.confirm.title', 'Turn on automatic replies?')}
        description={t(
          'ai.auto.confirm.text',
          'The AI will answer customers by itself from now on, under these rules.',
        )}
        confirmLabel={t('ai.auto.confirm.yes', 'Turn on')}
        cancelLabel={t('ai.auto.confirm.no', 'Not yet')}
        onConfirm={() => {
          setAsking(false);
          void save();
        }}
      />
      <AiQuestion
        open={guard.blocked}
        onClose={guard.stay}
        title={t('ai.leave.title', 'Leave without saving?')}
        description={t('ai.leave.text', 'Your changes are not saved.')}
        confirmLabel={t('ai.leave.yes', 'Leave')}
        cancelLabel={t('ai.leave.stay', 'Stay')}
        onConfirm={guard.leave}
      />
    </form>
  );
}
