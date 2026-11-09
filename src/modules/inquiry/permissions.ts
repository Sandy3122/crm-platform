// The Inquiry module's permissions (PADR-007, 040). Registered on the catalogue the API and the roles use.
// inquiries.view is checked per Location (the Inquiry's own); the other two are tenant-wide.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export function registerInquiryPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({ key: 'inquiries.view', module: 'inquiries', description: 'See Inquiries' });
  catalogue.register({
    key: 'inquiries.manage',
    module: 'inquiries',
    description: 'Create and change Inquiries, move their stage, set their Referrer and link visits',
  });
  catalogue.register({
    key: 'inquiry_settings.manage',
    module: 'inquiries',
    description: 'Change the Inquiry stages, lost reasons, sources and Referrers',
  });
  return catalogue;
}
