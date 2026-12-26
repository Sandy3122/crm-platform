// New test business (M17-07): the same function as `tools/ops/create-sandbox.ts`. A partner's test business has a fixed id
// from the partner code and a number, so sending the same form again finds the one already made instead of making a second.
// Owner and support. The admin's address stays in this component's memory and the request body.

import { businesses } from '@ops/api/businesses';
import { OpsError } from '@ops/api/client';
import {
  LabelledSelect,
  useFocusFirstError,
  useFocusOnFailure,
  WhyFields,
} from '@ops/components/business-form-parts';
import { PageStates } from '@ops/components/page-states';
import { businessActionsFor } from '@ops/lib/business-filters';
import { byField, checkNewTestBusiness, type NewTestBusinessDraft } from '@ops/lib/business-form';
import { businessProblemWords, countryName, fieldErrorWord } from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { session } from '@ops/session/store';
import { type FormEvent, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate } from 'react-router';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectItem } from '@/components/ui/select';

const EMPTY: NewTestBusinessDraft = {
  partner: '',
  number: '1',
  countryCode: 'AE',
  adminEmail: '',
  reason: '',
  ticket: '',
};

export function NewTestBusinessPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const actions = businessActionsFor(me?.role);
  const [draft, setDraft] = useState<NewTestBusinessDraft>(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [tries, setTries] = useState(0);
  useFocusOnFailure(failure, summary);
  useFocusFirstError(errors, tries, form);
  const navigate = useNavigate();
  useTitle(t('ops.newTest.title', 'New test business'));

  const set = <K extends keyof NewTestBusinessDraft>(key: K, value: NewTestBusinessDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => {
      if (!(key in e)) return e;
      const { [key]: _gone, ...rest } = e;
      return rest;
    });
  };

  // a new set of field errors: focus the first wrong field, in page order
  const showProblems = (problems: Record<string, string>) => {
    setErrors(problems);
    setTries((n) => n + 1);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFailure(null);
    const problems = byField(checkNewTestBusiness(draft));
    if (Object.keys(problems).length > 0) return showProblems(problems);
    setBusy(true);
    try {
      const { businessId, made } = await businesses.createTest({
        partner: draft.partner.trim(),
        number: Number(draft.number),
        countryCode: draft.countryCode as 'AE' | 'IN',
        adminEmail: draft.adminEmail.trim(),
        reason: draft.reason,
        ticket: draft.ticket.trim(),
      });
      setDraft(EMPTY);
      navigate(`/businesses/${businessId}`, { state: { made, test: true } });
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
  const heading = (
    <h1 className="text-[length:var(--text-2xl)] font-semibold">
      {t('ops.newTest.title', 'New test business')}
    </h1>
  );

  if (!actions.createTest)
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-6">
        {back}
        {heading}
        <PageStates state={{ kind: 'forbidden' }} />
      </div>
    );

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      {back}
      <div className="flex flex-col gap-1">
        {heading}
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t(
            'ops.newTest.lead',
            'A test business for a partner building against our API. It holds made-up data only and its messages never leave the platform. The same partner and number always point to the same business.',
          )}
        </p>
      </div>
      <form ref={form} onSubmit={submit} noValidate className="flex flex-col gap-6">
        <FormErrorSummary ref={summary} message={failure} />
        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-2 text-[length:var(--text-lg)] font-medium">
            {t('ops.newTest.section.partner', 'Partner')}
          </legend>
          <div data-field="partner">
            <FormField
              name="partner"
              label={t('ops.newTest.partner', 'Partner code')}
              description={t(
                'ops.newTest.partner.help',
                'Lower-case letters, digits and dashes, like acme-tools.',
              )}
              value={draft.partner}
              onChange={(v) => set('partner', v)}
              error={words('partner')}
              isRequired
              validationBehavior="aria"
              maxLength={32}
            >
              <Input dir="ltr" autoComplete="off" spellCheck={false} />
            </FormField>
          </div>
          <div data-field="number">
            <FormField
              name="number"
              label={t('ops.newTest.number', 'Number')}
              description={t('ops.newTest.number.help', 'Use 2, 3 and so on for more test businesses.')}
              value={draft.number}
              onChange={(v) => set('number', v)}
              error={words('number') && t('ops.field.number', 'Use a whole number from 1 to 999.')}
              isRequired
              validationBehavior="aria"
            >
              <Input dir="ltr" inputMode="numeric" autoComplete="off" />
            </FormField>
          </div>
          <div data-field="countryCode">
            <LabelledSelect
              label={t('ops.newTest.country', 'Country')}
              selectedKey={draft.countryCode}
              onChange={(v) => set('countryCode', v)}
              error={words('countryCode')}
              isRequired
            >
              {['AE', 'IN'].map((c) => (
                <SelectItem key={c} id={c}>
                  {countryName(c)}
                </SelectItem>
              ))}
            </LabelledSelect>
          </div>
          <div data-field="adminEmail">
            <FormField
              name="adminEmail"
              type="email"
              label={t('ops.newTest.adminEmail', "Partner's admin e-mail")}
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
            kind="test"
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
            {busy ? t('ops.newTest.saving', 'Creating…') : t('ops.newTest.submit', 'Create test business')}
          </Button>
        </div>
      </form>
    </div>
  );
}
