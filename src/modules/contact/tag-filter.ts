// The Contact-list tag filter (PADR-086 point 8: a "list" IS a saved view filtered by a tag; M6-10 slice 3). Its own
// file so the list query (`commands.ts`) and the tag commands (`tags.ts`) can both use it without importing each other.
//
// One SQL fragment per side, so the tag test goes INTO the one statement the caller's reach is already built in and
// never thins out a page after it was counted. Row level security makes the sub-query this tenant's rows only, so
// another tenant's tag id matches nothing, exactly like an id that does not exist.
import { sql } from '../../platform/db/index.ts';

export const carriesTag = (tagId: string, idColumn: string) =>
  sql<boolean>`exists (select 1 from contact.contact_tag t where t.contact_id = ${sql.ref(idColumn)} and t.tag_id = ${tagId})`;

export const carriesNotTag = (tagId: string, idColumn: string) =>
  sql<boolean>`not exists (select 1 from contact.contact_tag t where t.contact_id = ${sql.ref(idColumn)} and t.tag_id = ${tagId})`;
