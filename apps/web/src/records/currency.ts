// The currency of a new Deal (M1-18c2). A Location has a country code but no currency, so the starting value comes
// from a small built-in map for the markets served; this is a convenience, not a fact the API gave: any other country
// starts empty and the person types the ISO 4217 code. Pure, relative imports only (currency.test.ts).
const BY_COUNTRY: Record<string, string> = {
  AE: 'AED',
  IN: 'INR',
  SA: 'SAR',
  QA: 'QAR',
  KW: 'KWD',
  BH: 'BHD',
  OM: 'OMR',
  US: 'USD',
  GB: 'GBP',
};

export function currencyForCountry(country: string | null | undefined): string {
  return (country ? BY_COUNTRY[country.toUpperCase()] : undefined) ?? '';
}

/** What a person typed as the currency, as the API wants it (`^[A-Z]{3}$`); anything else is left for the form to refuse. */
export const normaliseCurrency = (text: string): string => text.trim().toUpperCase();

export const isCurrencyCode = (code: string): boolean => /^[A-Z]{3}$/.test(code);
