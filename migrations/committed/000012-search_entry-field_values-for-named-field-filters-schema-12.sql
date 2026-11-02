--! Previous: sha1:215a72a55ee1201a26e9f8fd6d703858ecb58272
--! Hash: sha1:96c27317794bcb1d51b3c86d68295c938afcf80a
--! Message: search_entry field_values for named-field filters (schema 12)

-- S17-31: named-field filters in search (PADR-036, 053). Expand only: one nullable-free column with a default; old
-- builds ignore it. Each entry is `<field id>=<lowercased value>`, written by the owning module for fields marked
-- searchable, in the row of the field's tier. It is a separate column (not external_refs) so a typed reference
-- cannot match it: the only way to filter on a field is the named-field filter, which checks field visibility.
-- Briefly needs an exclusive lock on a table written on every record save: give up rather than queue behind a long transaction.
set local lock_timeout = '5s';
alter table platform.search_entry add column if not exists field_values text[] not null default '{}';

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 12';
