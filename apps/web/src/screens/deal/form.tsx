// The Deal create and edit form (M1-18c2), a lazy chunk loaded when the sheet opens.
// - Create (POST /v1/deals, from a Lead's page: `inquiry_id` is the Lead's and fixed; the primary contact is the
//   Lead's, set by the server): amount, currency and, optionally, another Location than the Lead's.
// - Edit (PATCH, If-Match): Location, amount, currency. The amount and currency are left out of a record for a viewer
//   who may not read revenue: then they are not shown and never sent. The assignee (no staff list) and custom fields
//   (no definitions) are not offered.
// The amount is typed in major units (2,500.50) and sent as the integer `amount_minor` (250050) by string work with
// the currency's own exponent (lib/format.ts parseMoneyInput), never a float multiplication. A new Deal's currency
// starts from the Lead's Location country when the built-in map knows it (records/currency.ts); the person can
// change it. An edit sends only what differs from its baseline; if the currency changes the amount is sent with it, so the
// two always agree. State is React state in this component only.
import { useEffect, useRef, useState } from 'react';
import { api } from '@/api/client';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { moneyInputValue, parseMoneyInput } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { currencyForCountry, isCurrencyCode, normaliseCurrency } from '@/records/currency';
import { NONE, SelectField, type SelectOption } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { adoptLatest } from '@/records/form-state';
import { useLocations } from '@/records/lookups';
import { mergedContactLink } from '@/records/merged-link';
import { lower, t } from '@/records/t';
import { useWrite } from '@/records/write';
import type { Deal } from './shared';

type Money = { amount_minor?: number; currency?: string };
type Create = { inquiry_id: string; location_id?: string; amount_minor: number; currency: string };
type Update = { location_id?: string; amount_minor?: number; currency?: string };

export interface DealFormProps {
  /** a create: the Lead the Deal comes from */
  lead?: { id: string; location_id: string; contact_id: string };
  /** an edit */
  deal?: Deal;
  /** an edit: the live ETag (from the record's query) */
  etag?: string | null;
  onClose: () => void;
  onSaved: (written: { id: string; version: number }) => void;
}

export default function DealForm({ lead, deal, etag, onClose, onSaved }: DealFormProps) {
  const edit = deal !== undefined;
  const locations = useLocations();
  const money = (deal ?? {}) as Money;
  const showMoney = !edit || (money.amount_minor !== undefined && money.currency !== undefined);
  const startLocation = deal?.location_id ?? lead?.location_id ?? '';
  const startCurrency = money.currency ?? currencyForCountry(locations.byId.get(startLocation)?.country_code);

  const valuesOf = (record: Deal | undefined) => {
    const m = (record ?? {}) as Money;
    return {
      loc: record?.location_id ?? (startLocation || NONE),
      amount:
        m.amount_minor !== undefined && m.currency !== undefined
          ? moneyInputValue(m.amount_minor, m.currency)
          : '',
      currency: m.currency ?? startCurrency,
    };
  };
  type Values = ReturnType<typeof valuesOf>;
  const [base, setBase] = useState<Values>(() => valuesOf(deal));
  const [values, setValues] = useState<Values>(base);
  const [errors, setErrors] = useState<{ amount?: string; currency?: string }>({});
  const [nothing, setNothing] = useState(false);
  const deal1 = lower(entityLabel('deal', 'one'));
  // the Locations may arrive after the form opens: the starting currency is filled in once, never over the person's own
  const filled = useRef(false);
  useEffect(() => {
    if (edit || filled.current || startCurrency === '') return;
    filled.current = true;
    setValues((v) => (v.currency === '' ? { ...v, currency: startCurrency } : v));
  }, [edit, startCurrency]);
  const set = <K extends keyof Values>(key: K, value: Values[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setNothing(false);
  };

  const write = useWrite<Create | Update, { id: string; version: number }>({
    resource: 'deals',
    // a Contact's deals tab lives under ['contacts', id, 'deals']
    ...(lead ? { also: [['contacts']] } : {}),
    ...(deal ? { recordId: deal.id, etag } : {}),
    deferRefresh: true,
    place: (field) =>
      field === 'amount_minor'
        ? 'amount'
        : field === 'currency'
          ? 'currency'
          : field === 'location_id'
            ? 'location_id'
            : null,
    send: (body, h) =>
      deal
        ? api().PATCH('/v1/deals/{id}', {
            params: {
              path: { id: deal.id },
              header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey },
            },
            body: body as Update,
          })
        : api().POST('/v1/deals', {
            params: { header: { 'Idempotency-Key': h.idempotencyKey } },
            body: body as Create,
          }),
  });

  const submit = async () => {
    setNothing(false);
    const found: { amount?: string; currency?: string } = {};
    const currency = normaliseCurrency(values.currency);
    let minor = 0;
    if (showMoney) {
      if (!isCurrencyCode(currency))
        found.currency = t(
          'deals.form.currency.invalid',
          'Enter the three-letter currency code, for example AED.',
        );
      const parsed = parseMoneyInput(values.amount, isCurrencyCode(currency) ? currency : 'AED');
      if (!parsed.ok) {
        found.amount =
          parsed.reason === 'empty'
            ? t('deals.form.amount.required', 'Enter an amount.')
            : parsed.reason === 'negative'
              ? t('deals.form.amount.negative', 'The amount cannot be negative.')
              : parsed.reason === 'decimals'
                ? t('deals.form.amount.decimals', 'Use no more decimals than the currency has.')
                : parsed.reason === 'too_big'
                  ? t('deals.form.amount.tooBig', 'This amount is too large.')
                  : t('deals.form.amount.format', 'Enter the amount as a number, for example 2500.50.');
      } else minor = parsed.minor;
    }
    setErrors(found);
    if (found.amount || found.currency) return;

    let body: Create | Update;
    if (edit) {
      const changes: Update = {};
      if (values.loc !== base.loc && values.loc !== NONE) changes.location_id = values.loc;
      // what counts is the amount in minor units, not its text: "2500.5" and "2500.50" are the same amount
      const was = parseMoneyInput(base.amount, base.currency);
      const sameAmount = was.ok && was.minor === minor;
      if (showMoney && (!sameAmount || currency !== base.currency)) {
        changes.amount_minor = minor;
        changes.currency = currency;
      }
      if (Object.keys(changes).length === 0) {
        setNothing(true);
        return;
      }
      body = changes;
    } else {
      if (!lead) return;
      body = {
        inquiry_id: lead.id,
        // the Lead's Location is the default on the server: sent only when the person chose another
        ...(values.loc !== NONE && values.loc !== lead.location_id ? { location_id: values.loc } : {}),
        amount_minor: minor,
        currency,
      };
    }
    const written = await write.submit(body);
    if (written) onSaved(written);
  };

  /** 412: the latest values go into the fields the person did not touch; the baseline moves with it. */
  const reload = async () => {
    const read = await write.reload();
    if (!read) return;
    const latest = valuesOf(read.record as Deal);
    setValues((current) => adoptLatest(current, base, latest));
    setBase(latest);
  };

  const known = [...locations.byId.values()];
  const knownIds = new Set(known.map((l) => l.id));
  const places: SelectOption[] = [
    ...known.map((l) => ({ id: l.id, label: l.name })),
    ...[...new Set([base.loc, values.loc])]
      .filter((l) => l !== NONE && !knownIds.has(l) && !locations.isLoading)
      .map((l) => ({ id: l, label: t('deals.form.location.current', 'Current Location') })),
  ];
  const showLocation = !edit || deal.location_id !== undefined;

  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      submitLabel={
        edit ? t('form.save', 'Save changes') : t('deals.form.create', 'Create {deal}', { deal: deal1 })
      }
      pendingLabel={edit ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
      action={mergedContactLink(write.mergedInto)}
    >
      {showMoney ? (
        <>
          <FormField
            name="amount"
            label={t('deals.form.amount', 'Amount')}
            description={t('deals.form.amount.help', 'In the currency’s main unit, for example 2500.50.')}
            value={values.amount}
            onChange={(value) => {
              set('amount', value);
              setErrors((e) => ({ ...e, amount: undefined }));
            }}
            error={errors.amount}
            autoFocus
            isRequired
            validationBehavior="aria"
          >
            <Input inputMode="decimal" dir="ltr" />
          </FormField>
          <FormField
            name="currency"
            label={t('deals.form.currency', 'Currency')}
            description={t('deals.form.currency.help', 'Three letters, for example AED or INR.')}
            value={values.currency}
            onChange={(value) => {
              set('currency', value.toUpperCase());
              setErrors((e) => ({ ...e, currency: undefined }));
            }}
            error={errors.currency}
            isRequired
            validationBehavior="aria"
          >
            <Input maxLength={3} dir="ltr" autoCapitalize="characters" />
          </FormField>
        </>
      ) : null}
      {showLocation ? (
        <SelectField
          name="location_id"
          label={t('deals.form.location', 'Location')}
          value={values.loc}
          options={places}
          isDisabled={locations.isLoading}
          placeholder={t('deals.form.location.pick', 'Pick a Location')}
          onChange={(value) => set('loc', value)}
        />
      ) : null}
    </SheetForm>
  );
}
