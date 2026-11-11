// Synthetic Company-contact links for the Company specs (M1-18b). Invented ids only.
import type { components } from '../../src/api/schema.gen';
import { id } from './synthetic';

/** One row of GET /v1/companies/{id}/contacts: ids and a role code only, no name (API gap, see the report). */
export function companyLink(
  n = 1,
  over: Partial<components['schemas']['CompanyLink']> = {},
): components['schemas']['CompanyLink'] {
  return { company_id: id('company', 1), contact_id: id('contact', n), role: null, ...over };
}
