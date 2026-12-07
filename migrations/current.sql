-- Write the migration here. Expand/contract only (PADR-025).

-- M7-15: custom-field read view
-- PADR-034 (Stage 04 note) and PADR-085 point 6: the published, versioned read view of custom-field values, so a report
-- never reads the typed index table or raw JSONB as its contract. Codes, ids and typed values only: a choice gives its
-- option id, a yes/no, number, date or date-time its typed value; free text and references are NOT here (they can hold
-- personal data and no report counts them). Row-level security is the caller's (security_invoker), and the definition is
-- joined on tenant_id. Expand only: one new view, nothing else touched. Repeatable as written.
set local lock_timeout = '5s';
create or replace view platform.rv_field_value with (security_invoker = true) as
select v.tenant_id,
       v.entity_type,
       v.record_id,
       v.field_id,
       d.field_type,
       case when d.field_type = 'choice' then v.value_text end as option_id,
       v.value_bool,
       v.value_number,
       v.value_date,
       v.value_ts
from platform.field_value_index v
join platform.field_definition d on d.tenant_id = v.tenant_id and d.id = v.field_id
where d.field_type in ('choice', 'boolean', 'number', 'date', 'datetime');
revoke all on platform.rv_field_value from crm_app;
grant select on platform.rv_field_value to crm_app;
