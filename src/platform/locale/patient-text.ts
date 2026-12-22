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
