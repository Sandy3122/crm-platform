// Fixed words the PLATFORM itself sends to a patient as free text (not a provider template), by language (PADR-060: the
// locale component owns language-dependent output). The language comes from the Location's locale (`formatLocale`,
// a BCP 47 tag); a language with no entry falls back to English. Values are filled in by name; nothing a person typed
// ever goes in here. Add a language by adding its catalogue: the keys must match English.
import { formatPhone } from './phone.ts';

export type PatientTextKey = 'inbound.holding_reply';

type Catalogue = Record<PatientTextKey, (v: { clinicPhone: string }) => string>;

const EN: Catalogue = {
  'inbound.holding_reply': (v) =>
    `This number is not being monitored right now. Please call the clinic on ${v.clinicPhone}.`,
};

const CATALOGUES: Readonly<Record<string, Catalogue>> = { en: EN };

/** The language of a BCP 47 tag that has a catalogue ("en-AE" -> "en"), else English. */
export function patientLanguage(formatLocale: string | undefined): string {
  const lang = (formatLocale ?? '').split('-')[0]?.toLowerCase() ?? '';
  return Object.hasOwn(CATALOGUES, lang) ? lang : 'en';
}

/**
 * The text for `key` in the Location's language. A phone value is an E.164 number, written in international form (the
 * patient may be abroad, and a WhatsApp number is international anyway).
 */
export function patientText(
  key: PatientTextKey,
  formatLocale: string | undefined,
  v: { clinicPhone: string },
): string {
  const cat = CATALOGUES[patientLanguage(formatLocale)] ?? EN;
  return cat[key]({ clinicPhone: formatPhone(v.clinicPhone, 'ZZ') });
}

/**
 * M15-IX-11 (PADR-110 point 11, PADR-054 K as amended): the words put before an AI reply to tell the customer it comes from an
 * automated assistant, by the Location's language (a BCP 47 tag, as `patientText`). A language with no entry falls back to
 * English. NOT checked by a native speaker yet: `ar`.
 */
const AI_DISCLOSURE: Readonly<Record<string, string>> = {
  en: 'Automated assistant: ',
  ar: 'مساعد آلي: ',
};

export function aiDisclosurePrefix(formatLocale: string | undefined): string {
  const lang = (formatLocale ?? '').split(/[-_]/)[0]?.toLowerCase() ?? '';
  return Object.hasOwn(AI_DISCLOSURE, lang) ? (AI_DISCLOSURE[lang] as string) : (AI_DISCLOSURE.en as string);
}

/**
 * M16-08f (05f §47 point 6): the neutral word that stands in a message for a first name nobody gave (a lead stored as
 * "Lead"), by the template's language (`en`, `en_US`, `ar` ...): "Hello there" instead of "Hello Lead". A language with no
 * word falls back to English. Never a person's data.
 */
// The languages of the country packs (India and the United Arab Emirates: English, Hindi, Arabic). NOT checked by a native
// speaker yet: `ar` and `hi`. Any other language falls back to English; the builder warns (`first_name_may_be_unknown`).
const UNKNOWN_NAME: Readonly<Record<string, string>> = { en: 'there', ar: 'عميلنا العزيز', hi: 'जी' };

export function unknownNameWord(templateLanguage: string | undefined): string {
  const lang = (templateLanguage ?? '').split(/[-_]/)[0]?.toLowerCase() ?? '';
  return Object.hasOwn(UNKNOWN_NAME, lang) ? (UNKNOWN_NAME[lang] as string) : 'there';
}
