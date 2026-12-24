// The Inquiry module's permissions (PADR-007, 040). Registered on the catalogue the API and the roles use.
// inquiries.view is checked per Location (the Inquiry's own); so are inquiries.manage and inquiries.bulk on a move.
// inquiries.bulk (UI1-10) is needed IN ADDITION to inquiries.manage to change many Inquiries in one request.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export function registerInquiryPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({ key: 'inquiries.view', module: 'inquiries', description: 'See Inquiries' });
  catalogue.register({
    key: 'inquiries.manage',
    module: 'inquiries',
    description: 'Create and change Inquiries, move their stage, set their Referrer and link visits',
  });
  catalogue.register({
    key: 'inquiries.bulk',
    module: 'inquiries',
    description: 'Change many leads at once',
  });
  catalogue.register({
    key: 'inquiry_settings.manage',
    module: 'inquiries',
    description: 'Change the Inquiry stages, lost reasons, sources and Referrers',
  });
  // M16-03a: what the business keeps of a website visit (websites, URL values, mappings, source rules); routes in M16-03b
  catalogue.register({
    key: 'tracking.manage',
    module: 'inquiries',
    description: 'Change the websites, the URL values kept with a lead, their mappings and the source rules',
  });
  return catalogue;
}
