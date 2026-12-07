--! Previous: sha1:f6836570c3514700bba61232160fde18dd1a663d
--! Hash: sha1:1ba3bbfc61100d9e456b6d82bad656f830a0d79e
--! Message: m7-15 custom field read view

-- Write the migration here. Expand/contract only (PADR-025).

-- A timeout in the file as well as in `.gmrc`, as 000042 and later do.
set local lock_timeout = '5s';

-- M7-15: custom-field read view
-- PADR-034 (Stage 04 note) and PADR-085 point 6: the published, versioned read view of custom-field values, so a report
-- never reads the typed index table or raw JSONB as its contract. For now only choice and yes/no fields (the only ones a
-- breakdown counts): a choice gives its option id, a yes/no its value. Numbers, dates and free text are NOT here: a date
-- or a number can be personal data (a date of birth, an id number). Even a choice or yes/no can be a health fact, so the
-- view carries the field's `permission`, `filterable`, `status` and `classification`: EVERY consumer must check the
-- field's permission for the viewer (and that it is filterable) before it reads or counts a value (`record_access`:
-- the field has no permission of its own, so the record's access decides). Row-level security is
-- the caller's (security_invoker); the definition is joined on tenant_id, id and entity type. Expand only: one new view.
create or replace view platform.rv_field_value with (security_invoker = true) as
select v.tenant_id,
       v.entity_type,
       v.record_id,
       v.field_id,
       d.field_type,
       case when d.field_type = 'choice' then v.value_text end as option_id,
       case when d.field_type = 'boolean' then v.value_bool end as value_bool,
       d.permission,
       d.filterable,
       d.status,
       d.classification
from platform.field_value_index v
join platform.field_definition d
  on d.tenant_id = v.tenant_id and d.id = v.field_id and d.entity_type = v.entity_type
where d.field_type in ('choice', 'boolean');
revoke all on platform.rv_field_value from crm_app;
grant select on platform.rv_field_value to crm_app;

-- M7-15: the schema this migration leaves behind, the next after 000048. The breakdown reads the view, so this build
-- needs schema 49: SUPPORTED_SCHEMA {min: 49, latest: 49}.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 49';
