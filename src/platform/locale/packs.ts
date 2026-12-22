// Country packs (PADR-060): versioned, reviewed data that gives a new Location its STARTING values.
// A pack is a default, never a rule: the values are copied into the tenant's own settings, which the
// tenant's admins then edit. Nothing country-specific is hard-coded anywhere else in the code.
// Every value has a source and a review status. A value nobody has verified is `draft`, not a guess.

export type ReviewStatus =
  | 'reviewed' //       checked against the cited official source
  | 'draft' //          a sensible default nobody has verified yet: review before relying on it
  | 'owner-confirm'; // legal in nature: the owner's team confirms (no legal gates, but not silent either)

export interface BusinessHoursRange {
  /** ISO weekday: 1 = Monday ... 7 = Sunday. */
  day: number;
  /** Local wall-clock time, 24 h "HH:mm". */
  open: string;
  close: string;
}

export interface Holiday {
  /** "MM-DD" repeats every year; "YYYY-MM-DD" is that year only. */
  date: string;
  name: string;
}

/** The values a Location can have. All of them are editable by the tenant, within the checks in settings.ts. */
export interface LocaleDefaults {
  timeZone: string; // IANA
  phoneCountry: string; // ISO 3166 alpha-2: the default country for reading phone numbers
  currency: string; // ISO 4217
  /** BCP 47 tag; drives date and number formats through Intl. */
  formatLocale: string;
  emergencyNumber: string;
  businessHours: BusinessHoursRange[];
  holidays: Holiday[];
  ageOfMajority: number;
  /** WhatsApp local-storage region (ISO alpha-2), or null when Meta offers none. */
  whatsappStorageRegion: string | null;
}

export interface FactSource {
  status: ReviewStatus;
  source: string;
  note?: string;
}

export interface LocalePack {
  countryCode: string;
  version: string;
  /** International calling code, without "+". */
  callingCode: string;
  defaults: LocaleDefaults;
  /** One entry per default value: where it comes from and whether it was reviewed. */
  sources: Record<keyof LocaleDefaults, FactSource>;
}

const weekdays = (days: number[], open: string, close: string): BusinessHoursRange[] =>
  days.map((day) => ({ day, open, close }));

const CHECKED = '2026-10-23';

export const PACK_IN: LocalePack = {
  countryCode: 'IN',
  version: '2026-10-23.1',
  callingCode: '91',
  defaults: {
    timeZone: 'Asia/Kolkata',
    phoneCountry: 'IN',
    currency: 'INR',
    formatLocale: 'en-IN',
    emergencyNumber: '112',
    businessHours: weekdays([1, 2, 3, 4, 5, 6], '09:00', '18:00'),
    holidays: [
      { date: '01-26', name: 'Republic Day' },
      { date: '08-15', name: 'Independence Day' },
      { date: '10-02', name: 'Gandhi Jayanti' },
    ],
    ageOfMajority: 18,
    whatsappStorageRegion: 'IN',
  },
  sources: {
    timeZone: {
      status: 'reviewed',
      source: 'IANA time zone database: Asia/Kolkata (UTC+05:30, no daylight saving)',
    },
    phoneCountry: { status: 'reviewed', source: 'ITU-T E.164 country code +91' },
    currency: { status: 'reviewed', source: 'ISO 4217: INR' },
    formatLocale: { status: 'reviewed', source: 'Unicode CLDR en-IN (day first, lakh/crore digit grouping)' },
    emergencyNumber: {
      status: 'reviewed',
      source:
        'https://www.india.gov.in/directory/helpline (112, Integrated Helpline, ERSS); https://www.mha.gov.in',
      note: `checked ${CHECKED}; 112 is the single number, 102 (ambulance) also exists`,
    },
    businessHours: {
      status: 'draft',
      source: 'platform default, no official source',
      note: 'a starting point only; each clinic sets its own hours',
    },
    holidays: {
      status: 'reviewed',
      source: 'https://knowindia.india.gov.in/my-india-my-pride/national-days.php (fixed-date national days)',
      note: `checked ${CHECKED}; festival and state holidays move or differ: each tenant adds its own`,
    },
    ageOfMajority: {
      status: 'owner-confirm',
      source: 'Indian Majority Act, 1875 (18) as recalled; not verified here',
      note: 'legal value: owner team to confirm',
    },
    whatsappStorageRegion: {
      status: 'draft',
      source: 'docs/knowledge/07_CRM_RESEARCH.md R-026 (Meta lists India); not re-checked against Meta',
    },
  },
};

export const PACK_AE: LocalePack = {
  countryCode: 'AE',
  version: '2026-10-23.1',
  callingCode: '971',
  defaults: {
    timeZone: 'Asia/Dubai',
    phoneCountry: 'AE',
    currency: 'AED',
    formatLocale: 'en-AE',
    emergencyNumber: '999',
    businessHours: weekdays([1, 2, 3, 4, 5, 6], '09:00', '18:00'),
    holidays: [
      { date: '01-01', name: "New Year's Day" },
      { date: '12-02', name: 'National Day' },
      { date: '12-03', name: 'National Day' },
    ],
    ageOfMajority: 21,
    whatsappStorageRegion: 'AE',
  },
  sources: {
    timeZone: {
      status: 'reviewed',
      source: 'IANA time zone database: Asia/Dubai (UTC+04:00, no daylight saving)',
    },
    phoneCountry: { status: 'reviewed', source: 'ITU-T E.164 country code +971' },
    currency: { status: 'reviewed', source: 'ISO 4217: AED' },
    formatLocale: { status: 'reviewed', source: 'Unicode CLDR en-AE' },
    emergencyNumber: {
      status: 'reviewed',
      source:
        'https://u.ae/en/information-and-services/justice-safety-and-the-law/Safety/handling-emergencies (999 police, 998 ambulance, 997 fire)',
      note: `checked ${CHECKED}; 999 is the police number, 998 is the ambulance: a clinic may prefer 998`,
    },
    businessHours: {
      status: 'draft',
      source: 'platform default, no official source',
      note: 'a starting point only; each clinic sets its own hours',
    },
    holidays: {
      status: 'reviewed',
      source:
        'https://u.ae/en/information-and-services/public-holidays-and-religious-affairs/public-holidays (Cabinet Resolution No. 27 of 2024: 1 Jan; 2-3 Dec)',
      note: `checked ${CHECKED}; Islamic holidays follow moon sighting and the Cabinet may move days: each tenant adds them yearly`,
    },
    ageOfMajority: {
      status: 'owner-confirm',
      source: 'UAE Civil Transactions Law (21) as recalled; not verified here',
      note: 'legal value: owner team to confirm',
    },
    whatsappStorageRegion: {
      status: 'draft',
      source: 'docs/knowledge/07_CRM_RESEARCH.md R-026 (Meta lists the UAE); not re-checked against Meta',
    },
  },
};

const PACKS: Record<string, LocalePack> = { IN: PACK_IN, AE: PACK_AE };

/** The pack for a country, or undefined when none exists yet (other countries are set up by an operator). */
export function findPack(countryCode: string): LocalePack | undefined {
  return PACKS[countryCode];
}

/** The countries that have a pack: the list a tenant may add a Location in by itself (other countries need an operator). */
export function packCountries(): string[] {
  return Object.keys(PACKS);
}
