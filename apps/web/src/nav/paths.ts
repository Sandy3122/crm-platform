// Paths of the record screens, from the one navigation config (config.ts). A screen that links to another record
// never writes `/leads/...` by hand: it asks for the record type, so a renamed route moves everywhere at once.
// Ids only: no name or search text is ever part of a path. Pure (no i18n, no DOM, no router).
import { type EntityKey, NAV, type NavItem } from './config';

function moduleOf(entity: EntityKey): NavItem {
  const item = NAV.find((i) => i.entity === entity);
  if (!item) throw new Error(`no navigation module for the record type ${entity}`);
  return item;
}

/** The list path of a record type, e.g. `/leads` for `inquiry`. */
export function listPath(entity: EntityKey): string {
  return `/${moduleOf(entity).path}`;
}

/** The detail path of one record, optionally on a tab: `recordPath('inquiry', id)` is `/leads/<id>`. */
export function recordPath(entity: EntityKey, id: string, tab?: string): string {
  const base = `${listPath(entity)}/${encodeURIComponent(id)}`;
  return tab ? `${base}/${tab}` : base;
}
