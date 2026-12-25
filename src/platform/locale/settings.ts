// A Location's locale settings: what the tenant has chosen, starting from a country pack. Stored per Location
// (platform.location_locale); time zone and phone country live on platform.location itself.
// Every save passes through `validateSettings`, so a typo cannot reach booking, reminders or the assistant.
import type { Clock } from '../clock/index.ts';
import type { Tx } from '../db/index.ts';
import type { BusinessHoursRange, Holiday, LocaleDefaults, LocalePack } from './packs.ts';

/** The tenant's editable values. Same shape as the pack defaults. */
export type LocaleSettings = LocaleDefaults;

export interface FieldError {
  field: string;
  code: string;
}

export class LocaleValidationError extends Error {
  readonly errors: FieldError[];
  constructor(errors: FieldError[]) {
    super(`invalid locale settings: ${errors.map((e) => `${e.field}:${e.code}`).join(', ')}`);
    this.errors = errors;
  }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOLIDAY_DATE = /^(\d{4}-)?(\d{2})-(\d{2})$/;
const MAX_HOLIDAYS = 200;
const MAX_RANGES_PER_DAY = 4;

/** An IANA time zone the runtime knows (the one check for every time zone a tenant gives). */
export function isTimeZone(zone: unknown): boolean {
  if (typeof zone !== 'string' || zone === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function isFormatLocale(tag: unknown): boolean {
  if (typeof tag !== 'string') return false;
  try {
    return Intl.getCanonicalLocales(tag).length === 1;
  } catch {
    return false;
  }
}

function isRealDate(value: string): boolean {
  const m = HOLIDAY_DATE.exec(value);
  if (!m) return false;
  const year = m[1] ? Number(m[1].slice(0, 4)) : 2024; // a leap year, so "02-29" is allowed
  const month = Number(m[2]);
  const day = Number(m[3]);
  const t = new Date(Date.UTC(year, month - 1, day));
  return t.getUTCFullYear() === year && t.getUTCMonth() === month - 1 && t.getUTCDate() === day;
}

function checkHours(hours: unknown, errors: FieldError[]): void {
  if (!Array.isArray(hours)) return void errors.push({ field: 'businessHours', code: 'invalid' });
  const byDay = new Map<number, BusinessHoursRange[]>();
  for (const [i, h] of hours.entries()) {
    const field = `businessHours[${i}]`;
    const r = h as Partial<BusinessHoursRange> | null;
    if (!r || !Number.isInteger(r.day) || (r.day ?? 0) < 1 || (r.day ?? 0) > 7)
      errors.push({ field: `${field}.day`, code: 'invalid' });
    else if (typeof r.open !== 'string' || typeof r.close !== 'string')
      errors.push({ field, code: 'invalid' });
    else if (!HHMM.test(r.open) || !HHMM.test(r.close)) errors.push({ field, code: 'invalid_time' });
    else if (r.open >= r.close) errors.push({ field, code: 'open_after_close' });
    else byDay.set(r.day as number, [...(byDay.get(r.day as number) ?? []), r as BusinessHoursRange]);
  }
  for (const [day, ranges] of byDay) {
    if (ranges.length > MAX_RANGES_PER_DAY)
      errors.push({ field: `businessHours.day${day}`, code: 'too_many' });
    const sorted = [...ranges].sort((a, b) => a.open.localeCompare(b.open));
    for (let i = 1; i < sorted.length; i++) {
      if ((sorted[i - 1]?.close ?? '') > (sorted[i]?.open ?? ''))
        errors.push({ field: `businessHours.day${day}`, code: 'overlap' });
    }
  }
}

function checkHolidays(holidays: unknown, errors: FieldError[]): void {
  if (!Array.isArray(holidays) || holidays.length > MAX_HOLIDAYS)
    return void errors.push({ field: 'holidays', code: 'invalid' });
  for (const [i, h] of holidays.entries()) {
    const r = h as Partial<Holiday> | null;
    if (!r || typeof r.date !== 'string' || !isRealDate(r.date))
      errors.push({ field: `holidays[${i}].date`, code: 'invalid' });
    if (!r || typeof r.name !== 'string' || r.name.length < 1 || r.name.length > 100)
      errors.push({ field: `holidays[${i}].name`, code: 'invalid' });
  }
}

/** M16-11b: an ISO 4217 currency code the runtime knows (`AED`, `INR`); the one check of a currency. */
export function isCurrencyCode(code: unknown): code is string {
  return (
    typeof code === 'string' && /^[A-Z]{3}$/.test(code) && Intl.supportedValuesOf('currency').includes(code)
  );
}

/** Returns the settings in their exact stored shape, or throws LocaleValidationError listing every problem. */
export function validateSettings(input: unknown): LocaleSettings {
  const errors: FieldError[] = [];
  const s = (typeof input === 'object' && input !== null ? input : {}) as Partial<LocaleSettings>;
  if (!isTimeZone(s.timeZone)) errors.push({ field: 'timeZone', code: 'invalid' });
  if (typeof s.phoneCountry !== 'string' || !/^[A-Z]{2}$/.test(s.phoneCountry))
    errors.push({ field: 'phoneCountry', code: 'invalid' });
  if (typeof s.currency !== 'string' || !/^[A-Z]{3}$/.test(s.currency))
    errors.push({ field: 'currency', code: 'invalid' });
  if (!isFormatLocale(s.formatLocale)) errors.push({ field: 'formatLocale', code: 'invalid' });
  if (typeof s.emergencyNumber !== 'string' || !/^\+?\d{2,15}$/.test(s.emergencyNumber))
    errors.push({ field: 'emergencyNumber', code: 'invalid' });
  checkHours(s.businessHours, errors);
  checkHolidays(s.holidays, errors);
  if (!Number.isInteger(s.ageOfMajority) || (s.ageOfMajority ?? 0) < 16 || (s.ageOfMajority ?? 0) > 25)
    errors.push({ field: 'ageOfMajority', code: 'invalid' });
  if (
    s.whatsappStorageRegion !== null &&
    !(typeof s.whatsappStorageRegion === 'string' && /^[A-Z]{2}$/.test(s.whatsappStorageRegion))
  )
    errors.push({ field: 'whatsappStorageRegion', code: 'invalid' });
  if (errors.length > 0) throw new LocaleValidationError(errors);
  const v = s as LocaleSettings;
  return {
    timeZone: v.timeZone,
    phoneCountry: v.phoneCountry,
    currency: v.currency,
    formatLocale: v.formatLocale,
    emergencyNumber: v.emergencyNumber,
    businessHours: v.businessHours.map(({ day, open, close }) => ({ day, open, close })),
    holidays: v.holidays.map(({ date, name }) => ({ date, name })),
    ageOfMajority: v.ageOfMajority,
    whatsappStorageRegion: v.whatsappStorageRegion,
  };
}

/** Starting values for a new Location: a copy of the pack, so editing a Location never changes the pack. */
export function seedSettings(pack: LocalePack): LocaleSettings {
  return validateSettings(structuredClone(pack.defaults));
}

export interface LocationLocale {
  locationId: string;
  packCode: string;
  packVersion: string;
  settings: LocaleSettings;
  updatedAt: Date;
}

/** Writes the seeded row for a new Location. Used by tenant provisioning, in the new tenant's transaction. */
export async function insertSeededLocale(
  tx: Tx,
  locationId: string,
  pack: LocalePack,
  clock: Clock,
  settings: LocaleSettings = seedSettings(pack),
): Promise<void> {
  const { timeZone: _zone, phoneCountry: _phone, ...rest } = validateSettings(settings);
  await tx
    .insertInto('platform.location_locale')
    .values({
      location_id: locationId,
      pack_code: pack.countryCode,
      pack_version: pack.version,
      settings: JSON.stringify(rest),
      updated_at: clock.now(),
    })
    .execute();
}

/** A Location's locale, or null when it has none (or it belongs to another tenant: both answer the same). */
export async function getLocationLocale(tx: Tx, locationId: string): Promise<LocationLocale | null> {
  const row = await tx
    .selectFrom('platform.location_locale as l')
    .innerJoin('platform.location as loc', (j) =>
      j.onRef('loc.tenant_id', '=', 'l.tenant_id').onRef('loc.id', '=', 'l.location_id'),
    )
    .select([
      'l.location_id',
      'l.pack_code',
      'l.pack_version',
      'l.settings',
      'l.updated_at',
      'loc.time_zone',
      'loc.phone_country',
    ])
    .where('l.location_id', '=', locationId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    locationId: row.location_id,
    packCode: row.pack_code,
    packVersion: row.pack_version,
    // time zone and phone country are read from the Location row: one place for each value
    settings: {
      ...(row.settings as LocaleSettings),
      timeZone: row.time_zone,
      phoneCountry: row.phone_country,
    },
    updatedAt: new Date(row.updated_at),
  };
}

/**
 * Replaces a Location's settings (all values, validated). Returns false when the Location is not visible.
 * A Location with no row yet (a country without a pack) gets one on its first save, marked as custom.
 */
export async function saveLocationLocale(
  tx: Tx,
  locationId: string,
  input: unknown,
  clock: Clock,
): Promise<boolean> {
  const settings = validateSettings(input);
  const { timeZone, phoneCountry, ...rest } = settings;
  const loc = await tx
    .selectFrom('platform.location')
    .select('country_code')
    .where('id', '=', locationId)
    .executeTakeFirst();
  if (!loc) return false; // checked first, so nothing is written for an unknown Location
  await tx
    .updateTable('platform.location')
    .set({ time_zone: timeZone, phone_country: phoneCountry })
    .where('id', '=', locationId)
    .execute();
  const json = JSON.stringify(rest);
  const now = clock.now();
  await tx
    .insertInto('platform.location_locale')
    .values({
      location_id: locationId,
      pack_code: loc.country_code,
      pack_version: 'custom',
      settings: json,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'location_id']).doUpdateSet({ settings: json, updated_at: now }),
    )
    .execute();
  return true;
}
