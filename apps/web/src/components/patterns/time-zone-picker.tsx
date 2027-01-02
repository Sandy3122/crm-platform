// The time zone field (M15-S3): type a city, a country or an offset ("kolkata", "india", "GMT+5") and pick
// "Kolkata, India · GMT+5:30". One picker for every form that asks for a time zone (the operator console's New business,
// the CRM's first-run Location). What it does and why is in lib/time-zones.ts; in short:
//   - the value is a zone name the browser can use, not only one it lists (the country pack's `Asia/Kolkata` is accepted
//     as is and shows as one choice with `Asia/Calcutta`); showing a held value never rewrites it, and a pick sends the
//     modern name;
//   - the chosen country's zones come first;
//   - leaving the box (or Enter) with half-typed text picks the zone it can only mean ("kolk", "india"); when it could
//     mean several or none, the text stays, the value is emptied and the field says "Pick a time zone from the list.";
//     Escape puts the chosen zone's text back.
// Keyboard and screen readers: React Aria's combobox (arrow keys, Enter, Escape, the list announced); the label, help
// text and error are the combobox's own, so they are tied to the box. The list opens when typing, with the arrow key or
// with the button (not on focus, so moving focus here after an error does not open it), shows 100 zones at most, and is
// not filtered until something is typed. The list of zones is built when the person first gets here or when the
// browser is idle, not on every render.
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { Key } from 'react-aria-components';
import { useFieldError } from '@/components/patterns/form-pattern';
import { ComboBox, ComboBoxItem } from '@/components/ui/combobox';
import { i18n } from '@/lib/i18n';
import { bestMatch, findZones, type ZoneOption, zoneIndexFor } from '@/lib/time-zones';

// the app's translate idiom (the same as components/patterns/data-table.tsx): English until a catalogue has the id
const t = (id: string, message: string, values?: Record<string, unknown>) => i18n._(id, values, { message });

/** Zones shown at once; a line below says to type to narrow it (the list is not virtualised). */
const CAP = 100;
const MORE = '__more__';
const moreOption: ZoneOption = {
  id: MORE,
  value: '',
  label: '',
  city: '',
  countryCode: null,
  country: '',
  offset: '',
  haystack: '',
};
const DISABLED = [MORE];

export interface TimeZonePickerProps {
  /** the API field name, which a server error is matched to (optional where the form does its own errors) */
  name?: string;
  label: string;
  description?: string;
  /** a zone name, or '' for none yet */
  value: string;
  /** called with the modern zone name, or '' when the text left in the box means no one zone */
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
  const { error: serverError, clear } = useFieldError(name ?? '');
  const locale = i18n.locale || 'en';
  // one per language for the whole page; only the zones asked for are built until the list is first needed
  const index = zoneIndexFor(locale);
  const chosen = value ? index.optionFor(value, countryCode) : null;
  const shown = chosen?.label ?? value;

  // what the box holds, and whether the person has typed (until then the list shows everything)
  const [text, setText] = useState(shown);
  const [typed, setTyped] = useState(false);
  const [lastShown, setLastShown] = useState(shown);
  const [ownClear, setOwnClear] = useState(false);
  const [notOne, setNotOne] = useState(false);
  const [active, setActive] = useState(false);
  if (shown !== lastShown) {
    // the value changed: by this field emptying it (the text stays), or by the form (a country was picked: show it)
    setLastShown(shown);
    if (ownClear) setOwnClear(false);
    else {
      setText(shown);
      setTyped(false);
      setNotOne(false);
    }
  }

  // the whole list is built when the box is first used, or when the browser has nothing else to do
  useEffect(() => {
    const warm = () => index.warm();
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(warm);
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(warm, 300);
    return () => clearTimeout(id);
  }, [index]);
  if (active) index.warm();
  const version = index.version;
  const items = useMemo(() => {
    if (!active) return [] as ZoneOption[];
    // `version` is read so a zone the index met later (a held zone the browser did not list) shows up
    void version;
    const found = findZones(index, typed ? text : '', countryCode);
    return found.length > CAP ? [...found.slice(0, CAP), moreOption] : found;
  }, [index, version, active, typed, text, countryCode]);

  const escaped = useRef(false);
  const picked = useRef<Key | null>(null);

  const apply = (option: ZoneOption) => {
    setTyped(false);
    setNotOne(false);
    setText(option.label);
    // the same zone again (or the alias already held) is no change: the form keeps the name it has
    if (option.id === chosen?.id) return;
    clear();
    onChange(option.value);
  };

  // the box was left, or Enter was pressed, with text that is not a pick from the list
  const settle = () => {
    if (!typed || !text.trim()) {
      setTyped(false);
      return setText(shown);
    }
    const match = bestMatch(index, text);
    if (match) return apply(match);
    setNotOne(true);
    if (chosen) {
      setOwnClear(true);
      onChange('');
    }
  };

  const choose = (key: Key | null) => {
    if (key !== null && key !== chosen?.id) {
      const option = index.options.find((o) => o.id === key);
      if (option) return apply(option);
    }
    if (escaped.current) {
      escaped.current = false;
      setTyped(false);
      setNotOne(false);
      return setText(shown);
    }
    // the held zone again: a click on it (the item says so just after) or the box being left with text typed
    const same = key;
    setTimeout(() => {
      if (same !== null && picked.current === same) {
        picked.current = null;
        const option = index.options.find((o) => o.id === same);
        if (option) apply(option);
      } else settle();
    }, 0);
  };

  const error = localError ?? (notOne ? t('timeZone.pick', 'Pick a time zone from the list.') : serverError);

  return (
    <ComboBox<ZoneOption>
      label={label}
      {...(description ? { description } : {})}
      {...(error ? { errorMessage: error } : {})}
      items={items}
      disabledKeys={DISABLED}
      selectedKey={chosen?.id ?? null}
      inputValue={text}
      onInputChange={(v) => {
        escaped.current = false;
        setText(v);
        setTyped(v !== shown);
        setNotOne(false);
      }}
      onSelectionChange={choose}
      onFocus={() => setActive(true)}
      onOpenChange={(open) => open && setActive(true)}
      isRequired={isRequired}
      isDisabled={isDisabled}
      autoFocus={autoFocus}
      validationBehavior="aria"
      placeholder={t('timeZone.placeholder', 'Search a city, a country or an offset')}
      emptyText={t(
        'timeZone.empty',
        'No time zone matches. Try a city, a country or an offset such as GMT+5.',
      )}
      inputProps={{
        spellCheck: false,
        // the shown text is selected, so typing replaces it
        onFocus: (e) => e.currentTarget.select(),
        onKeyDown: (e) => {
          if (e.key === 'Escape') escaped.current = true;
        },
      }}
    >
      {(o) =>
        o.id === MORE ? (
          <ComboBoxItem id={MORE} textValue={t('timeZone.more', 'Type to narrow the list')} isDisabled>
            <span className="text-[color:var(--color-muted)]">
              {t('timeZone.more', 'Type to narrow the list')}
            </span>
          </ComboBoxItem>
        ) : (
          <ComboBoxItem
            id={o.id}
            textValue={o.label}
            className="justify-between gap-3"
            onAction={() => {
              picked.current = o.id;
            }}
          >
            <Row option={o} />
          </ComboBoxItem>
        )
      }
    </ComboBox>
  );
}

function Row({ option }: { option: ZoneOption }): ReactNode {
  return (
    <>
      <span className="min-w-0 truncate">
        {option.country ? `${option.city}, ${option.country}` : option.city}
      </span>
      {option.offset ? (
        <bdi dir="ltr" className="shrink-0 text-[length:var(--text-sm)]">
          {option.offset}
        </bdi>
      ) : null}
    </>
  );
}
