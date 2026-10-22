// The synthetic personal data the privacy scan hunts for (PADR-057 A6, A11). Everything here is invented:
// names are made up, phones use reserved or obviously fake ranges, e-mails use the `.invalid` TLD.
// Tests plant these values to prove the scan fails; no channel may ever contain them.

export interface SyntheticSet {
  names: readonly string[];
  phones: readonly string[];
  emails: readonly string[];
  /** text a patient or staff member would type in a message */
  messages: readonly string[];
  /** text a user would type in a search box */
  searches: readonly string[];
}

export const SYNTHETIC: SyntheticSet = {
  names: ['Asha Rao', 'Zainab Qureshi-Test', 'Rohan Fakename'],
  phones: ['+971 50 000 0199', '+91 98765 00123'],
  emails: ['asha.rao@clinic-test.invalid', 'zainab.q@clinic-test.invalid'],
  messages: [
    'Please confirm my root canal appointment for Tuesday',
    'I have a toothache since last night and need help',
  ],
  searches: ['crown replacement dr verma', 'patients with diabetes over fifty'],
};
