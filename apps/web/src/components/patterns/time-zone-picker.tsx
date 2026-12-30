// The time zone field (M15-S3): type a city, a country or an offset ("kolkata", "india", "GMT+5") and pick
// "Kolkata, India · GMT+5:30". One picker for every form that asks for a time zone (the operator console's New business,
// the CRM's first-run Location). What it does and why is in lib/time-zones.ts; in short:
//   - the value is a zone name the browser can use, not only one it lists (the country pack's `Asia/Kolkata` is accepted
//     as is and shows as one choice with `Asia/Calcutta`); the value in the form is never rewritten by showing it;
//   - the chosen country's zones come first;
//   - leaving the box without picking puts the chosen zone's text back, so the field never holds a half-typed value.
// Keyboard and screen readers: React Aria's combobox (arrow keys, Enter, Escape, the list announced); the label,
// help text and error are tied to the box. The list is not filtered until something is typed, so opening it shows all.
import { CircleAlert } from 'lucide-react';
import { type ReactNode, useId, useMemo, useState } from 'react';
import type { Key } from 'react-aria-components';
import { useFieldError } from '@/components/patterns/form-pattern';
import { ComboBox, ComboBoxItem } from '@/components/ui/combobox';
import { Icon } from '@/components/ui/icon';
import { i18n } from '@/lib/i18n';
import { createZoneIndex, findZones, type ZoneOption } from '@/lib/time-zones';

// the app's translate idiom (the same as components/patterns/data-table.tsx): English until a catalogue has the id
const t = (id: string, message: string) => i18n._(id, undefined, { message });

export interface TimeZonePickerProps {
  /** the API field name, which a server error is matched to (optional where the form does its own errors) */
  name?: string;
  label: string;
  description?: string;
  /** a zone name, or '' for none yet */
  value: string;
  onChange: (zone: string) => void;
  /** an upper-case two-letter country code: its zones are listed first */
  countryCode?: string;
  /** a problem the form found itself */
  error?: string | undefined;
  isRequired?: boolean;
  isDisabled?: boolean;
  /** the field's own wrapper tells where focus goes on an error: it finds the first input */
  autoFocus?: boolean;
}

export function TimeZonePicker({
  name,
  label,
  description,
  value,
  onChange,
  countryCode,
  error: localError,
  isRequired,
  isDisabled,
  autoFocus,
}: TimeZonePickerProps) {
  const ids = useId();
  const labelId = `${ids}-label`;
  const descriptionId = `${ids}-description`;
  const errorId = `${ids}-error`;
  const requiredId = `${ids}-required`;
  const { error: serverError, clear } = useFieldError(name ?? '');
  const error = localError ?? serverError;
  const locale = i18n.locale || 'en';
  // made once per language: ~420 zones and the table of countries
  const index = useMemo(() => createZoneIndex(locale), [locale]);
  const chosen = value ? index.optionFor(value) : null;
  const shown = chosen?.label ?? value;

  // what the box holds, and whether the person has typed (until then the list shows everything)
  const [text, setText] = useState(shown);
  const [typed, setTyped] = useState(false);
  const [lastShown, setLastShown] = useState(shown);
  if (shown !== lastShown) {
    // the form changed the value (a country was picked): show it
    setLastShown(shown);
    setText(shown);
    setTyped(false);
  }

  // cheap (the text to search is made once per option); not memoised, as the index grows when `optionFor` meets a zone
  // the browser accepts but did not list
  const items = findZones(index, typed ? text : '', countryCode);

  const choose = (key: Key | null) => {
    setTyped(false);
    if (key === null) return setText(shown);
    const option = index.options.find((o) => o.id === key);
    if (!option) return setText(shown);
    setText(option.label);
    // the same zone again (or the alias already held) is no change: the form keeps the name it has
    if (option.id === chosen?.id) return;
    clear();
    onChange(option.id);
  };

  return (
    <div className="flex w-full flex-col gap-1">
      <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
        {label}
      </span>
      {description ? (
        <span id={descriptionId} className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
          {description}
        </span>
      ) : null}
      {isRequired ? (
        <span id={requiredId} className="sr-only">
          {t('form.required', 'Required')}
        </span>
      ) : null}
      <ComboBox<ZoneOption>
        aria-labelledby={labelId}
        aria-describedby={
          [description ? descriptionId : '', isRequired ? requiredId : '', error ? errorId : '']
            .filter(Boolean)
            .join(' ') || undefined
        }
        items={items}
        selectedKey={chosen?.id ?? null}
        inputValue={text}
        onInputChange={(v) => {
          setText(v);
          setTyped(v !== shown);
        }}
        onSelectionChange={choose}
        menuTrigger="focus"
        isInvalid={Boolean(error)}
        isRequired={isRequired}
        isDisabled={isDisabled}
        autoFocus={autoFocus}
        validationBehavior="aria"
        placeholder={t('timeZone.placeholder', 'Search a city, a country or an offset')}
        emptyText={t(
          'timeZone.empty',
          'No time zone matches. Try a city, a country or an offset such as GMT+5.',
        )}
        inputProps={{ spellCheck: false }}
      >
        {(o) => (
          <ComboBoxItem id={o.id} textValue={o.label} className="justify-between gap-3">
            <Row option={o} />
          </ComboBoxItem>
        )}
      </ComboBox>
      {error ? (
        <p
          id={errorId}
          className="flex items-start gap-1 text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
        >
          <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

function Row({ option }: { option: ZoneOption }): ReactNode {
  return (
    <>
      <span className="min-w-0 truncate">
        {option.country ? `${option.city}, ${option.country}` : option.city}
      </span>
      {option.offset ? (
        <bdi dir="ltr" className="shrink-0 text-[length:var(--text-sm)] opacity-80">
          {option.offset}
        </bdi>
      ) : null}
    </>
  );
}
