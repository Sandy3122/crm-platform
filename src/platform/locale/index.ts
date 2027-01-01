// Locale component (PADR-060): country packs as starting values, tenant-owned settings, phone numbers, hours.
export {
  addWorkingDays,
  expandHours,
  isHoliday,
  isOpenAt,
  isoWeekday,
  localDateTime,
  type OpenInterval,
  zonedToUtc,
} from './hours.ts';
export {
  type BusinessHoursRange,
  type FactSource,
  findPack,
  type Holiday,
  type LocaleDefaults,
  type LocalePack,
  PACK_AE,
  PACK_IN,
  packCountries,
  type ReviewStatus,
} from './packs.ts';
export {
  aiDisclosurePrefix,
  aiEmergencyReplyText,
  aiHoldingReplyText,
  type PatientTextKey,
  patientLanguage,
  patientText,
  unknownNameWord,
} from './patient-text.ts';
export {
  countryDashNumber,
  formatPhone,
  lastDigitsKey,
  MIN_LAST_DIGITS,
  type NormalizedPhone,
  normalizePhone,
  reverseDigits,
} from './phone.ts';
export {
  type FieldError,
  getLocationLocale,
  insertSeededLocale,
  isCurrencyCode,
  isTimeZone,
  type LocaleSettings,
  LocaleValidationError,
  type LocationLocale,
  saveLocationLocale,
  seedSettings,
  validateSettings,
} from './settings.ts';
