// The sheet that adds or changes an incoming webhook (M16-07, A4): its name, the Location its leads go to, the kind of
// source, the field that names a lead in the tool (so a repeat is one lead) and the most deliveries a minute. A change sends
// only what the person changed, with the version it was made from. The secret is not here: it is made by the server and
// shown once by the page, in a dialog.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { entityLabel } from '@/nav/labels';
import { SelectField } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { useLocationsQuery } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { checkLimit } from '../settings/lead-forms-rules';
import {
  changeSource,
  createSource,
  ROOT,
  type Source,
  type SourceWithSecret,
  useSourceWrite,
} from './incoming-data';
import {
  MAX_PATH,
  mergeReloadedSource,
  patchOfSource,
  type SourceValues,
  valuesOfSource,
} from './incoming-rules';
import { categoryWords } from './incoming-words';

export const CATEGORIES = [
  'website',
  'meta_ads',
  'google_ads',
  'whatsapp_ad',
  'referral',
  'walk_in',
  'phone',
  'organic_social',
  'other',
] as const;
const EMPTY: SourceValues = { name: '', location: '', category: 'website', idPath: '', rate: '' };
const MAX_RATE = 6000;
const DEFAULT_RATE = 600;

export function SourceForm({
  source,
  onClose,
  onCreated,
  onSaved,
}: {
  source?: Source;
  onClose: () => void;
  onCreated?: (made: SourceWithSecret) => void;
  onSaved?: () => void;
}) {
  const locations = useLocationsQuery();
  const queryClient = useQueryClient();
  // `base` is what the sheet was opened with (and, after Reload, what was read then). A save sends only what differs from
  // it, so a field a colleague changed meanwhile is never put back to the old value by a copy of the live record.
  const [base, setBase] = useState<SourceValues>(
    source ? valuesOfSource(source) : { ...EMPTY, rate: String(DEFAULT_RATE) },
  );
  // the version the person started from: it moves on only at Reload, never because the page read the source again (that
  // would let a save overwrite a colleague's change of the same field without a 412)
  const [version, setVersion] = useState(source?.version);
  const [values, setValues] = useState<SourceValues>(base);
  const { name, category, idPath, rate } = values;
  const set = (change: Partial<SourceValues>) => {
    setValues((v) => ({ ...v, ...change }));
    setNothing(false);
  };
  // the two rarely needed settings stay closed unless they hold something or are wrong
  const [more, setMore] = useState(
    Boolean(source?.id_path) || (source ? source.rate_limit_per_minute !== DEFAULT_RATE : false),
  );
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [nothing, setNothing] = useState(false);
  const create = useSourceWrite<Parameters<typeof createSource>[0], SourceWithSecret>({
    send: createSource,
    inSheet: true,
  });
  const change = useSourceWrite<Parameters<ReturnType<typeof changeSource>>[0], Source>({
    ...(source ? { id: source.id } : {}),
    ...(version !== undefined ? { version } : {}),
    send: changeSource(source?.id ?? ''),
    inSheet: true,
  });
  const write = source ? change : create;
  // a refusal by the server of a folded-away field opens the fold too
  const refused = Boolean(write.errors.fieldErrors.id_path || write.errors.fieldErrors.rate);
  useEffect(() => {
    if (refused) setMore(true);
  }, [refused]);
  // the Location a new source starts with: the only one, or the first, so the person is not asked to choose among one
  const chosen = values.location || (source ? '' : (locations.data?.[0]?.id ?? ''));

  const submit = async () => {
    const trimmed = name.trim();
    const rateCheck = checkLimit(rate, MAX_RATE);
    const found = {
      name: trimmed === '' ? fieldMessage('required') : undefined,
      location: chosen === '' ? t('incoming.field.location', 'Choose one of your Locations.') : undefined,
      id_path:
        idPath.trim().length > MAX_PATH
          ? t('incoming.map.path.long', 'A path can have up to 200 characters.')
          : undefined,
      rate:
        rateCheck === 'ok'
          ? undefined
          : rateCheck === 'required'
            ? fieldMessage('required')
            : t('incoming.field.rate.range', 'Enter a whole number from 1 to {max}.', {
                max: String(MAX_RATE),
              }),
    };
    setErrors(found);
    if (found.id_path || found.rate) setMore(true);
    if (Object.values(found).some(Boolean)) return;
    const path = idPath.trim();
    if (!source) {
      const made = await create.submit({
        name: trimmed,
        location_id: chosen,
        source_category: category,
        ...(path === '' ? {} : { id_path: path }),
        rate_limit_per_minute: Number(rate),
      });
      if (made) {
        onClose();
        onCreated?.(made);
      }
      return;
    }
    const patch = patchOfSource({ ...values, name: trimmed, location: chosen }, base);
    if (!patch) {
      setNothing(true);
      return;
    }
    if (await change.submit(patch)) {
      onClose();
      onSaved?.();
    }
  };

  // 412: read the source again; what was typed stays, a field that was not touched takes the newest value
  const reload = async () => {
    if (!source) return;
    await write.refresh();
    await write.reload();
    const latest = queryClient.getQueryData<Source>([ROOT, source.id]);
    if (!latest) return;
    const fresh = valuesOfSource(latest);
    setValues((typed) => mergeReloadedSource(typed, base, fresh));
    setBase(fresh);
    setVersion(latest.version);
  };

  return (
    <SheetForm
      write={{
        ...write,
        message:
          write.message ??
          (nothing ? t('form.nothingChanged', 'Nothing has changed yet. Change a field first.') : null),
      }}
      submitLabel={source ? t('form.save', 'Save changes') : t('incoming.form.add', 'Add incoming webhook')}
      pendingLabel={source ? t('form.saving', 'Saving…') : t('form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      <FormField
        name="name"
        label={t('incoming.form.name', 'Name')}
        description={t(
          'incoming.form.name.help',
          'Shown in the list. Do not put personal details in it. For example: Website builder.',
        )}
        value={name}
        onChange={(v) => set({ name: v })}
        autoFocus
        isRequired
        validationBehavior="aria"
        {...(errors.name ? { error: errors.name } : {})}
      >
        <Input autoComplete="off" maxLength={100} />
      </FormField>
      <SelectField
        name="location"
        label={t('incoming.form.location', 'Location')}
        description={t(
          'incoming.form.location.help',
          'The Location its {leads} go to, unless the matching names another.',
          {
            leads: lower(entityLabel('inquiry', 'many')),
          },
        )}
        value={chosen}
        options={(locations.data ?? []).map((l) => ({ id: l.id, label: l.name }))}
        onChange={(v) => set({ location: v })}
        {...(errors.location ? { error: errors.location } : {})}
      />
      <SelectField
        name="category"
        label={t('incoming.form.category', 'Kind of source')}
        description={t('incoming.form.category.help', 'Used to say where the {leads} came from.', {
          leads: lower(entityLabel('inquiry', 'many')),
        })}
        value={category}
        options={CATEGORIES.map((c) => ({ id: c, label: categoryWords(c) }))}
        onChange={(v) => set({ category: CATEGORIES.find((c) => c === v) ?? 'other' })}
      />
      <details
        open={more}
        onToggle={(e) => setMore(e.currentTarget.open)}
        className="flex flex-col gap-4"
        data-more-settings
      >
        <summary className="w-fit cursor-pointer rounded-[var(--radius-control)] text-[length:var(--text-sm)] font-medium text-[var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]">
          {t('incoming.form.more', 'More settings')}
        </summary>
        <div className="mt-4 flex flex-col gap-4">
          <FormField
            name="id_path"
            label={t('incoming.form.idPath', 'Id field')}
            description={t(
              'incoming.form.idPath.help',
              'The path of the field that names a {lead} in your tool, for example {example}. The same id twice is one {lead}.',
              { lead: lower(entityLabel('inquiry', 'one')), example: 'data.id' },
            )}
            value={idPath}
            onChange={(v) => set({ idPath: v })}
            validationBehavior="aria"
            {...(errors.id_path ? { error: errors.id_path } : {})}
          >
            <Input dir="ltr" autoComplete="off" spellCheck={false} />
          </FormField>
          <FormField
            name="rate"
            label={t('incoming.form.rate', 'Deliveries a minute')}
            description={t(
              'incoming.form.rate.help',
              'The most deliveries it takes each minute. More are told to wait.',
            )}
            value={rate}
            onChange={(v) => set({ rate: v })}
            isRequired
            validationBehavior="aria"
            {...(errors.rate ? { error: errors.rate } : {})}
          >
            <Input dir="ltr" inputMode="numeric" autoComplete="off" />
          </FormField>
        </div>
      </details>
    </SheetForm>
  );
}
