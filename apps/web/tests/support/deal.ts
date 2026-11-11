// Synthetic Deal parties and subject links for the Deal specs (M1-18b). Invented ids only.
import type { components } from '../../src/api/schema.gen';
import { id } from './synthetic';

type S = components['schemas'];

const uid = (prefix: string, n: number): string =>
  `01900000-0000-7000-8000-${prefix}${String(n).padStart(10, '0')}`;

/** A Contact party (`company_id: null`). The row has ids and a role code only, no name. */
export function contactParty(n: number, over: Partial<S['DealParty']> = {}): S['DealParty'] {
  return {
    id: uid('d1', n),
    deal_id: id('deal', 1),
    contact_id: id('contact', n),
    company_id: null,
    role: 'guarantor',
    visibility: 'none',
    created_at: '2030-03-02T08:00:00.000Z',
    ...over,
  };
}

/** A Company party (`contact_id: null`). */
export function companyParty(n: number, over: Partial<S['DealParty']> = {}): S['DealParty'] {
  return contactParty(n, { contact_id: null, company_id: id('company', n), role: 'payer', ...over });
}

/** A link to a vertical's record: a type code, an id and a role code. The core never reads the record. */
export function subjectLink(n: number, over: Partial<S['DealSubjectLink']> = {}): S['DealSubjectLink'] {
  return {
    id: uid('d2', n),
    deal_id: id('deal', 1),
    subject_type: 'dental.treatment_plan',
    subject_id: uid('d3', n),
    role: 'primary_plan',
    created_at: '2030-03-02T08:00:00.000Z',
    ...over,
  };
}
