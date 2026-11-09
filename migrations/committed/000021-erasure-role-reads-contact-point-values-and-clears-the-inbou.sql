--! Previous: sha1:72550a8a96a9bf426eb05b814e04ddc73b46175c
--! Hash: sha1:0534b291bc4d14945e96c42c024bf10a1b1a518e
--! Message: erasure role reads contact point values and clears the inbound WhatsApp tables; schema version 21

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-09 (isolation-auditor finding): erasure must also clear what the person left in the inbound WhatsApp tables,
-- which are keyed by the WhatsApp number (the contact_wa_id), not by Contact id. The erasure role gets:
--  * the kind and value of contact points, so the work can turn a deleted point of the erased person into the number
--    to look for (the work only reads the points the ledger names, and the catalog check pins this list);
--  * the number column of the two inbound tables, and DELETE on them, nothing else.
-- Under row-level security inside one tenant, like the rest of crm_eraser's grants (tools/checks/db-catalog.ts).
grant usage on schema inbound to crm_eraser;
revoke all on inbound.whatsapp_conversation, inbound.whatsapp_consent from crm_eraser;
grant select (kind, value) on contact.contact_point to crm_eraser;
grant select (contact_wa_id), delete on inbound.whatsapp_conversation to crm_eraser;
grant select (contact_wa_id), delete on inbound.whatsapp_consent to crm_eraser;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 21';
