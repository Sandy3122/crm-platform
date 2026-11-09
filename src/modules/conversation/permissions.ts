// The Conversation module's permissions (PADR-007, 040). Registered on the catalogue the API and the roles use. Both
// are checked per Location (the thread's own). Message bodies need the health tier permission `health_data.view`
// (or `clinical_record.view`), which the platform catalogue already holds: it is reused, never re-registered.
// `messages.send` is NOT added here: sending comes with the channel logic in M4.
import type { PermissionCatalogue } from '../../platform/policy/index.ts';

export function registerConversationPermissions(catalogue: PermissionCatalogue): PermissionCatalogue {
  catalogue.register({
    key: 'conversations.view',
    module: 'conversations',
    description: 'See conversations',
  });
  catalogue.register({
    key: 'conversations.manage',
    module: 'conversations',
    description: 'Create and change conversations and log messages on them',
  });
  return catalogue;
}
