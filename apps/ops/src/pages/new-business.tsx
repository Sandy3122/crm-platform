// New business (M17-07): the same function as `tools/ops/create-tenant.ts`, plus the first admin's invite. Owner and
// support; another plan than the starting one only for the owner. The admin's address stays in this component's memory
// and the request body: never in the URL, the title, browser storage or a log.

import { type BusinessOptions, businesses } from '@ops/api/businesses';
import { OpsError } from '@ops/api/client';
import {
  LabelledSelect,
  useFocusFirstError,
  useFocusOnFailure,
  WhyFields,
} from '@ops/components/business-form-parts';
import { PageStates } from '@ops/components/page-states';
import { businessActionsFor } from '@ops/lib/business-filters';
import {
  byField,
  checkNewBusiness,
  currencies,
  type NewBusinessDraft,
  newBusinessBody,
  timeZones,
} from '@ops/lib/business-form';
import { businessProblemWords, countryName, fieldErrorWord, planWord } from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { session } from '@ops/session/store';
import { type FormEvent, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate } from 'react-router';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectItem } from '@/components/ui/select';

const EMPTY: NewBusinessDraft = {
  name: '',
  countryCode: '',
  timeZone: '',
  currency: '',
  planCode: '',
  locationName: '',
  adminEmail: '',
  reason: '',
  ticket: '',
};

export function NewBusinessPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const actions = businessActionsFor(me?.role);
  const [options, setOptions] = useState<BusinessOptions | null | 'error'>(null);
  const [draft, setDraft] = useState<NewBusinessDraft>(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const summary = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [tries, setTries] = useState(0);
  useFocusOnFailure(failure, summary);
  useFocusFirstError(errors, tries, form);
  const navigate = useNavigate();
  useTitle(t('ops.newBusiness.title', 'New business'));
  const zones = useMemo(timeZones, []);
  const money = useMemo(currencies, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Try again
  useEffect(() => {
    if (!actions.create) return;
    setOptions(null);
    businesses.options().then(setOptions, () => setOptions('error'));
  }, [actions.create, attempt]);

  const set = <K extends keyof NewBusinessDraft>(key: K, value: NewBusinessDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => {
      if (!(key in e)) return e;
      const { [key]: _gone, ...rest } = e;
      return rest;
    });
  };

  const pickCountry = (code: string) => {
    if (options === null || options === 'error') return;
    const c = options.countries.find((x) => x.code === code);
    // the country's usual time zone and currency fill in; both stay editable
    setDraft((d) => ({
      ...d,
      countryCode: code,
      timeZone: c?.timeZone ?? d.timeZone,
      currency: c?.currency ?? d.currency,
    }));
    setErrors(({ countryCode: _a, timeZone: _b, currency: _c, ...rest }) => rest);
  };

  // a new set of field errors: focus the first wrong field, in page order
  const showProblems = (problems: Record<string, string>) => {
    setErrors(problems);
    setTries((n) => n + 1);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (options === null || options === 'error' || busy) return;
    setFailure(null);
    const problems = byField(
      checkNewBusiness(
        draft,
        options.countries.map((c) => c.code),
      ),
    );
    if (Object.keys(problems).length > 0) return showProblems(problems);
    setBusy(true);
    try {
      const { businessId } = await businesses.create(newBusinessBody(draft, options.startingPlan));
      setDraft(EMPTY); // the address leaves memory with the form
      navigate(`/businesses/${businessId}`, { state: { made: true } });
    } catch (err) {
      if (err instanceof OpsError && err.status === 422 && err.errors.length > 0)
        showProblems(byField(err.errors));
      else setFailure(businessProblemWords(err));
    } finally {
      setBusy(false);
    }
  };

  const words = (field: string) =>
    errors[field] ? fieldErrorWord(field, errors[field] as string) : undefined;

  const back = (
    <Link
      to="/businesses"
      className="text-[length:var(--text-sm)] text-[var(--color-accent)] underline-offset-4 hover:underline"
    >
      {t('ops.businesses.back', 'Back to businesses')}
    </Link>
  );

  if (!actions.create)
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-6">
        {back}
        <h1 className="text-[length:var(--text-2xl)] font-semibold">
          {t('ops.newBusiness.title', 'New business')}
        </h1>
        <PageStates state={{ kind: 'forbidden' }} />
      </div>
    );

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      {back}
      <div className="flex flex-col gap-1">
        <h1 className="text-[length:var(--text-2xl)] font-semibold">
          {t('ops.newBusiness.title', 'New business')}
        </h1>
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'ops.newBusiness.lead',
            'Sets up the business with one location and e-mails its first admin an invite. The admin adds everyone else.',
          )}
        </p>
      </div>

      {options === null ? <PageStates state={{ kind: 'loading' }} /> : null}
      {options === 'error' ? (
        <PageStates state={{ kind: 'error', onRetry: () => setAttempt((n) => n + 1) }} />
      ) : null}

      {options !== null && options !== 'error' ? (
        <form ref={form} onSubmit={submit} noValidate className="flex flex-col gap-6">
          <FormErrorSummary ref={summary} message={failure} />
          <fieldset className="grid gap-4 sm:grid-cols-2">
            <legend className="mb-2 text-[length:var(--text-lg)] font-medium">
              {t('ops.newBusiness.section.business', 'Business')}
            </legend>
            <div data-field="name" className="sm:col-span-2">
              <FormField
                name="name"
                label={t('ops.newBusiness.name', 'Business name')}
                value={draft.name}
                onChange={(v) => set('name', v)}
                error={words('name')}
                isRequired
                validationBehavior="aria"
                maxLength={200}
              >
                <Input autoComplete="off" />
              </FormField>
            </div>
            <div data-field="countryCode">
              <LabelledSelect
                label={t('ops.newBusiness.country', 'Country')}
                selectedKey={draft.countryCode || null}
                onChange={pickCountry}
                error={words('countryCode')}
                isRequired
              >
                {options.countries.map((c) => (
                  <SelectItem key={c.code} id={c.code}>
                    {countryName(c.code)}
                  </SelectItem>
                ))}
              </LabelledSelect>
            </div>
            <div data-field="planCode">
              {actions.choosePlan ? (
                <LabelledSelect
                  label={t('ops.newBusiness.plan', 'Plan')}
                  selectedKey={draft.planCode || options.startingPlan}
                  onChange={(v) => set('planCode', v)}
                  error={words('planCode')}
                >
                  {options.plans.map((p) => (
                    <SelectItem key={p} id={p}>
                      {planWord(p)}
                    </SelectItem>
                  ))}
                </LabelledSelect>
              ) : (
                <div className="flex flex-col gap-1">
                  <span className="text-[length:var(--text-sm)] font-medium">
                    {t('ops.newBusiness.plan', 'Plan')}
                  </span>
                  <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {t('ops.newBusiness.planFixed', '{plan}. An owner can change it later.', {
                      plan: planWord(options.startingPlan),
                    })}
                  </p>
                </div>
              )}
            </div>
            <div data-field="timeZone">
              <FormField
                name="timeZone"
                label={t('ops.newBusiness.timeZone', 'Time zone')}
                description={t(
                  'ops.newBusiness.timeZone.help',
                  'Filled in from the country. Change it if needed.',
                )}
                value={draft.timeZone}
                onChange={(v) => set('timeZone', v)}
                error={words('timeZone')}
                isRequired
                validationBehavior="aria"
              >
                <Input dir="ltr" list="ops-time-zones" autoComplete="off" spellCheck={false} />
              </FormField>
              <datalist id="ops-time-zones">
                {zones.map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </div>
            <div data-field="currency">
              <FormField
                name="currency"
                label={t('ops.newBusiness.currency', 'Currency')}
                value={draft.currency}
                onChange={(v) => set('currency', v.toUpperCase())}
                error={words('currency')}
                isRequired
                validationBehavior="aria"
                maxLength={3}
              >
                <Input dir="ltr" list="ops-currencies" autoComplete="off" spellCheck={false} />
              </FormField>
              <datalist id="ops-currencies">
                {money.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </div>
            <div data-field="locationName" className="sm:col-span-2">
              <FormField
                name="locationName"
                label={t('ops.newBusiness.location', 'First location name (optional)')}
                description={t('ops.newBusiness.location.help', 'Leave empty to use the business name.')}
                value={draft.locationName}
                onChange={(v) => set('locationName', v)}
                maxLength={200}
              >
                <Input autoComplete="off" />
              </FormField>
            </div>
          </fieldset>

          <fieldset className="grid gap-4 sm:grid-cols-2">
            <legend className="mb-2 text-[length:var(--text-lg)] font-medium">
              {t('ops.newBusiness.section.admin', 'First admin')}
            </legend>
            <div data-field="adminEmail" className="sm:col-span-2">
              <FormField
                name="adminEmail"
                type="email"
                label={t('ops.newBusiness.adminEmail', 'Admin e-mail')}
                description={t(
                  'ops.newBusiness.adminEmail.help',
                  'The invite goes here. It is not shown again after you save.',
                )}
                value={draft.adminEmail}
                onChange={(v) => set('adminEmail', v)}
                error={words('adminEmail')}
                isRequired
                validationBehavior="aria"
              >
                <Input dir="ltr" inputMode="email" autoComplete="off" spellCheck={false} />
              </FormField>
            </div>
          </fieldset>

          <fieldset className="grid gap-4 sm:grid-cols-2">
            <legend className="mb-2 text-[length:var(--text-lg)] font-medium">
              {t('ops.form.section.why', 'Why')}
            </legend>
            <WhyFields
              kind="create"
              reason={draft.reason}
              ticket={draft.ticket}
              onReason={(v) => set('reason', v)}
              onTicket={(v) => set('ticket', v)}
              errors={errors}
            />
          </fieldset>

          <div className="flex flex-wrap justify-end gap-2 border-t border-[var(--color-line)] pt-4">
            <Button variant="outline" onPress={() => navigate('/businesses')} isDisabled={busy}>
              {t('ops.form.cancel', 'Cancel')}
            </Button>
            <Button type="submit" isDisabled={busy}>
              {busy
                ? t('ops.newBusiness.saving', 'Creating…')
                : t('ops.newBusiness.submit', 'Create business')}
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
