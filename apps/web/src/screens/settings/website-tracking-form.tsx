// The setup of one website on the page "WhatsApp > Website tracking" (M15-S7-5): how the website opens WhatsApp (three plain
// choices), the business's WhatsApp numbers and, for a website that already adds its own visitor ID, where that ID lives and
// what it looks like, with a box to test the pattern. One PATCH /v1/tracking/websites/{id} with `whatsapp`, with If-Match.
// Only what the person changed is sent; after a 412 what was typed stays and an untouched field takes the newest value.
// Nothing here is personal data. The sample message of the test box lives in this component's state and nowhere else.
import { useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, FlaskConical } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { components } from '@/api/schema.gen';
import { FormErrorSummary, FormErrorsProvider, FormField } from '@/components/patterns/form-pattern';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import { changeWebsite, SITES, type Website, type Written } from '../ads/data';
import { HEADING, PANEL, QUIET } from '../ads/parts';
import { etagOfVersion } from '../ads/rules';
import { websiteRefusal } from '../ads/words';
import { checkPattern, type PatternChecked } from './website-tracking-data';
import {
  checkValues,
  MODES,
  mergeReloaded,
  NAME_MAX,
  nameExample,
  PATTERN_MAX,
  PRESETS,
  type PresetChoice,
  patchOf,
  placeField,
  presetOf,
  SAMPLE_MAX,
  SOURCES,
  valuesOf,
  type WaValues,
} from './website-tracking-rules';
import {
  checkFailedWords,
  fieldWords,
  foundWords,
  modeHelp,
  modeName,
  nameHelp,
  nameLabel,
  nothingFoundWords,
  numbersHelp,
  numbersLabel,
  patternHelp,
  patternLabel,
  patternProblemWords,
  patternWarningWords,
  presetName,
  problemWords,
  recommended,
  savedPatternWarningTitle,
  sourceHelp,
  sourceName,
  testHelp,
  testTitle,
  validWords,
  weakPatternWords,
} from './website-tracking-words';

type Patch = components['schemas']['TrackingWebsitePatch'];

const SUBTITLE = 'text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]';

type PatternWarning = components['schemas']['TrackingPatternWarning'];

/** The warnings of a valid but weak pattern, each with the warning icon (never the green tick). */
function PatternWarnings({
  title,
  warnings,
  part,
}: {
  title: string;
  warnings: PatternWarning[];
  part: string;
}) {
  if (warnings.length === 0) return null;
  return (
    <div
      className="flex flex-col gap-1 text-[length:var(--text-sm)] text-[var(--color-ink)]"
      data-part={part}
    >
      <p className="flex items-start gap-2">
        <Icon
          icon={CircleAlert}
          name="CircleAlert"
          className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
        />
        {title}
      </p>
      <ul className="flex list-disc flex-col gap-1 ps-10">
        {warnings.map((w) => (
          <li key={w} data-pattern-warning={w}>
            {patternWarningWords(w)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---- the test box ---- */

type Test =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'done'; result: PatternChecked; sampled: boolean }
  | { kind: 'failed'; error: unknown };

/**
 * "Test this pattern": paste a made-up message and see what the pattern finds, or why it was refused. The answer is for the
 * pattern as typed at that moment: typing again clears it, so an old answer is never read against a new pattern.
 */
function PatternTest({ pattern }: { pattern: string }) {
  const [sample, setSample] = useState('');
  const [test, setTest] = useState<Test>({ kind: 'idle' });
  const round = useRef(0);
  const live = useId();
  // a changed pattern makes the answer out of date; a request still running is ignored when it returns
  // biome-ignore lint/correctness/useExhaustiveDependencies: the pattern is the trigger, not a value read inside
  useEffect(() => {
    round.current += 1;
    setTest({ kind: 'idle' });
  }, [pattern]);

  const run = async () => {
    const mine = ++round.current;
    setTest({ kind: 'busy' });
    try {
      const result = await checkPattern(pattern, sample);
      if (mine === round.current) setTest({ kind: 'done', result, sampled: sample.trim() !== '' });
    } catch (error) {
      if (mine === round.current) setTest({ kind: 'failed', error });
    }
  };

  // a valid pattern with warnings never gets the green "fine": it works, with what to know first
  const weak = test.kind === 'done' && test.result.valid ? (test.result.warnings ?? []) : [];
  return (
    <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3">
      <div>
        <h3 className={SUBTITLE}>{testTitle()}</h3>
        <p className={QUIET}>{testHelp()}</p>
      </div>
      <FormField
        name="sample"
        label={t('whatsapp.tracking.test.sample', 'A made-up message')}
        value={sample}
        onChange={setSample}
      >
        <Textarea rows={2} maxLength={SAMPLE_MAX} dir="auto" spellCheck={false} autoComplete="off" />
      </FormField>
      <div>
        <Button
          type="button"
          variant="outline"
          isPending={test.kind === 'busy'}
          isDisabled={pattern.trim() === ''}
          onPress={() => void run()}
        >
          <Icon icon={FlaskConical} name="FlaskConical" className="size-4" />
          {test.kind === 'busy'
            ? t('whatsapp.tracking.test.running', 'Testing…')
            : t('whatsapp.tracking.test.run', 'Test pattern')}
        </Button>
      </div>
      <div id={live} role="status" aria-live="polite" data-test-result className="flex flex-col gap-2">
        {test.kind === 'failed' ? (
          <p className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-danger)]">
            <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
            {checkFailedWords(test.error)}
          </p>
        ) : test.kind === 'done' && !test.result.valid ? (
          <p className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-danger)]">
            <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
            {test.result.problem ? patternProblemWords(test.result.problem) : checkFailedWords(null)}
          </p>
        ) : test.kind === 'done' && test.sampled && test.result.found.length === 0 ? (
          <p className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            <Icon
              icon={CircleAlert}
              name="CircleAlert"
              className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
            />
            {nothingFoundWords()}
          </p>
        ) : test.kind === 'done' && test.sampled ? (
          <div className="flex flex-col gap-1 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            <p className="flex items-start gap-2">
              {weak.length > 0 ? (
                <Icon
                  icon={CircleAlert}
                  name="CircleAlert"
                  className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
                />
              ) : (
                <Icon
                  icon={CircleCheck}
                  name="CircleCheck"
                  className="mt-0.5 size-4 shrink-0 text-[var(--color-success)]"
                />
              )}
              {foundWords(test.result.found.length)}
            </p>
            <ul className="flex flex-col gap-1 ps-6">
              {test.result.found.map((id) => (
                <li key={id}>
                  <code
                    dir="ltr"
                    className="break-all rounded-[var(--radius-control)] bg-[var(--color-surface)] px-1.5 py-0.5"
                  >
                    {id}
                  </code>
                </li>
              ))}
            </ul>
          </div>
        ) : test.kind === 'done' && weak.length === 0 ? (
          <p className="flex items-start gap-2 text-[length:var(--text-sm)] text-[var(--color-ink)]">
            <Icon
              icon={CircleCheck}
              name="CircleCheck"
              className="mt-0.5 size-4 shrink-0 text-[var(--color-success)]"
            />
            {validWords()}
          </p>
        ) : null}
        <PatternWarnings title={weakPatternWords()} warnings={weak} part="test-warnings" />
      </div>
    </div>
  );
}

/* ---- where the ID lives ---- */

function SiteIdPlace({
  values,
  set,
  errors,
  disabled,
  savedWarnings,
}: {
  values: WaValues;
  set: (patch: Partial<WaValues>) => void;
  errors: Record<string, string | undefined>;
  disabled: boolean;
  /** the warnings of the saved pattern, while the pattern shown is the saved one (review L6); read-only viewers see them too */
  savedWarnings: PatternWarning[];
}) {
  const sourceId = useId();
  const presetId = useId();
  const [choice, setChoice] = useState<PresetChoice>(presetOf(values.pattern));
  return (
    <div className="flex flex-col gap-5 border-s-2 border-[var(--color-line)] ps-4" data-part="site-id">
      <div className="flex flex-col gap-2">
        <span id={sourceId} className={SUBTITLE}>
          {t('whatsapp.tracking.source.title', 'Where does your site keep the visitor ID?')}
        </span>
        <RadioGroup
          aria-labelledby={sourceId}
          value={values.source}
          isDisabled={disabled}
          onChange={(v) => set({ source: SOURCES.find((s) => s === v) ?? values.source })}
          className="gap-3"
        >
          {SOURCES.map((s) => (
            <Radio key={s} value={s} className="items-start">
              <span className="flex flex-col">
                <span>{sourceName(s)}</span>
                <span className={QUIET}>{sourceHelp(s)}</span>
              </span>
            </Radio>
          ))}
        </RadioGroup>
      </div>
      <FormField
        name="name"
        label={nameLabel(values.source)}
        description={`${nameHelp()} ${t('whatsapp.tracking.name.example', 'For example: {example}', { example: nameExample(values.source) })}`}
        value={values.name}
        onChange={(name) => set({ name })}
        isDisabled={disabled}
        isRequired
        validationBehavior="aria"
        {...(errors.name ? { error: errors.name } : {})}
      >
        <Input maxLength={NAME_MAX} dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
      <div className="flex flex-col gap-2">
        <span id={presetId} className={SUBTITLE}>
          {patternLabel()}
        </span>
        <p className={QUIET}>{patternHelp()}</p>
        <RadioGroup
          aria-labelledby={presetId}
          value={choice}
          isDisabled={disabled}
          onChange={(v) => {
            const next: PresetChoice = v === 'uuid' || v === 'v_two_parts' ? v : 'custom';
            setChoice(next);
            const preset = PRESETS.find((p) => p.id === next);
            if (preset) set({ pattern: preset.pattern });
          }}
          className="gap-2"
        >
          {([...PRESETS.map((p) => p.id), 'custom'] as PresetChoice[]).map((id) => (
            <Radio key={id} value={id}>
              {presetName(id)}
            </Radio>
          ))}
        </RadioGroup>
        {choice === 'custom' ? (
          <FormField
            name="pattern"
            label={t('whatsapp.tracking.pattern.custom', 'Your pattern')}
            value={values.pattern}
            onChange={(pattern) => set({ pattern })}
            isDisabled={disabled}
            isRequired
            validationBehavior="aria"
            {...(errors.pattern ? { error: errors.pattern } : {})}
          >
            <Input maxLength={PATTERN_MAX} dir="ltr" autoComplete="off" spellCheck={false} />
          </FormField>
        ) : errors.pattern ? (
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {errors.pattern}
          </p>
        ) : null}
        {choice === 'custom' ? (
          <PatternWarnings
            title={savedPatternWarningTitle()}
            warnings={savedWarnings}
            part="saved-warnings"
          />
        ) : null}
      </div>
      {disabled ? null : <PatternTest pattern={values.pattern} />}
    </div>
  );
}

/* ---- the form ---- */

export function WhatsappSetup({ website, may }: { website: Website; may: boolean }) {
  const [base, setBase] = useState<WaValues>(valuesOf(website.whatsapp));
  // the version the person started from: it moves on only after a save or Reload, never because the page read the website
  // again (that would let a save overwrite a colleague's change of the same field without a 412)
  const [version, setVersion] = useState(website.version);
  const [values, setValues] = useState<WaValues>(base);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [saved, setSaved] = useState(false);
  // the warnings of the saved pattern: from the read, then from each save's answer (review L6)
  const [savedWarnings, setSavedWarnings] = useState<PatternWarning[]>(website.pattern_warnings ?? []);
  const summary = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const write = useWrite<Patch, Written>({
    resource: SITES,
    recordId: website.id,
    etag: etagOfVersion(version),
    // the form's own fields: the ones of the Websites sheet are not on this page
    place: placeField,
    fieldWords,
    send: (body, h) => changeWebsite(website.id)(body, h),
    messageFor: websiteRefusal,
  });
  const set = (patch: Partial<WaValues>) => {
    setSaved(false);
    setValues((v) => ({ ...v, ...patch }));
    setErrors((e) => ({ ...e, ...Object.fromEntries(Object.keys(patch).map((k) => [k, undefined])) }));
  };
  const patch = patchOf(values, base);
  const dirty = patch !== null;

  const submit = async () => {
    const problems = checkValues(values);
    setErrors(Object.fromEntries(problems.map((p) => [p.field, problemWords(p)])));
    const first = problems[0];
    if (first) {
      // the keyboard lands on the first field that needs fixing
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(`form [name="${first.field}"]`)?.focus(),
      );
      return;
    }
    if (!patch) return;
    const done: Written | null = await write.submit({ whatsapp: patch });
    if (done) {
      setBase(values);
      setVersion(done.version);
      setSavedWarnings(done.pattern_warnings ?? []);
      setSaved(true);
    }
  };

  // 412: read the website again; what was typed stays, an untouched field takes the newest value
  const reload = async () => {
    await write.refresh();
    await write.reload();
    const latest = queryClient.getQueryData<Website>([SITES, website.id]);
    if (!latest) return;
    const next = valuesOf(latest.whatsapp);
    setValues((typed) => mergeReloaded(typed, base, next));
    setBase(next);
    setVersion(latest.version);
    setSavedWarnings(latest.pattern_warnings ?? []);
  };

  // a refusal that names a field of this form goes under that field; the others stay in the message above the button
  const fieldErrors = write.errors.fieldErrors;
  const serverError = (name: string): string | undefined => fieldErrors[name]?.join(' ');
  const shown = {
    name: errors.name ?? serverError('name'),
    pattern: errors.pattern ?? serverError('pattern'),
    numbers: errors.numbers ?? serverError('numbers'),
  };

  useEffect(() => {
    if (write.failures > 0) summary.current?.focus();
  }, [write.failures]);

  const disabled = !may;
  return (
    <FormErrorsProvider errors={write.errors}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        noValidate
      >
        <div className="flex flex-col gap-2">
          <RadioGroup
            aria-labelledby="setup-h"
            value={values.mode}
            isDisabled={disabled}
            onChange={(v) => set({ mode: MODES.find((m) => m === v) ?? values.mode })}
            className="gap-3"
          >
            {MODES.map((m) => (
              <Radio key={m} value={m} className="items-start">
                <span className="flex flex-col">
                  <span className="flex flex-wrap items-center gap-2">
                    {modeName(m)}
                    {m === 'auto' ? <Badge variant="outline">{recommended()}</Badge> : null}
                  </span>
                  <span className={QUIET}>{modeHelp(m)}</span>
                </span>
              </Radio>
            ))}
          </RadioGroup>
        </div>
        <FormField
          name="numbers"
          label={numbersLabel()}
          description={numbersHelp()}
          value={values.numbers}
          onChange={(numbers) => set({ numbers })}
          isDisabled={disabled}
          validationBehavior="aria"
          {...(shown.numbers ? { error: shown.numbers } : {})}
        >
          <Textarea rows={3} dir="ltr" spellCheck={false} autoComplete="off" />
        </FormField>
        {values.mode === 'site_id' ? (
          <SiteIdPlace
            values={values}
            set={set}
            errors={{ name: shown.name, pattern: shown.pattern }}
            disabled={disabled}
            savedWarnings={values.pattern === base.pattern ? savedWarnings : []}
          />
        ) : null}
        {write.message ? (
          <FormErrorSummary
            ref={summary}
            message={write.message}
            action={
              write.conflict ? (
                <Button size="sm" onPress={() => void reload()} isPending={write.reloading}>
                  {t('whatsapp.tracking.reload', 'Load the newest version')}
                </Button>
              ) : undefined
            }
          />
        ) : null}
        {may ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" isPending={write.pending} isDisabled={!dirty}>
              {write.pending
                ? t('whatsapp.tracking.saving', 'Saving…')
                : t('whatsapp.tracking.save', 'Save changes')}
            </Button>
            <p role="status" className={QUIET}>
              {write.reloaded
                ? t('whatsapp.tracking.reloaded', 'Newest version loaded. What you typed is kept.')
                : saved
                  ? t('whatsapp.tracking.savedLine', 'All changes saved.')
                  : dirty
                    ? t('whatsapp.tracking.unsaved', 'You have changes that are not saved.')
                    : ''}
            </p>
          </div>
        ) : null}
      </form>
    </FormErrorsProvider>
  );
}

/** The setup, in its panel. */
export function SetupPanel({ website, may }: { website: Website; may: boolean }) {
  return (
    <section aria-labelledby="setup-h" className={`${PANEL} flex flex-col gap-4`} data-part="setup">
      <h2 id="setup-h" className={HEADING}>
        {t('whatsapp.tracking.setup.title', '2. How your website opens WhatsApp')}
      </h2>
      <WhatsappSetup key={website.id} website={website} may={may} />
    </section>
  );
}
