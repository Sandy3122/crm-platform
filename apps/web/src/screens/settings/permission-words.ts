// The area a permission belongs to, in the product's words (M15-DEL-F). The API groups permissions by a module key
// ("inquiries", "platform"); staff see the tenant's own record words ("Leads") and translated area names instead. A key
// that is not listed here (a new module) is shown capitalised until it gets its words.
import { entityLabel } from '@/nav/labels';
import { t } from '@/records/t';

const AREAS: Record<string, () => string> = {
  contacts: () => entityLabel('contact'),
  companies: () => entityLabel('company'),
  inquiries: () => entityLabel('inquiry'),
  inquiry: () => entityLabel('inquiry'),
  deals: () => entityLabel('deal'),
  tasks: () => entityLabel('task'),
  scheduling: () => entityLabel('booking'),
  conversations: () => t('settings.roles.area.conversations', 'Conversations'),
  messaging: () => t('settings.roles.area.messaging', 'Messages'),
  workflows: () => t('settings.roles.area.workflows', 'Automations'),
  reporting: () => t('settings.roles.area.reporting', 'Reports'),
  integration: () => t('settings.roles.area.integration', 'Connections'),
  platform: () => t('settings.roles.area.platform', 'Workspace'),
};

export function permissionArea(module: string): string {
  return AREAS[module]?.() ?? module.charAt(0).toLocaleUpperCase() + module.slice(1);
}
