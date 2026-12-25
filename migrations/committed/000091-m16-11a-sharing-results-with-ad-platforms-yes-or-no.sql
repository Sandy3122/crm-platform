--! Previous: sha1:33bb0cb8a2bfca35d3fb483d3c04531119958617
--! Hash: sha1:d89d08910b2c228f11ff6a892933bd0505f24d6f
--! Message: m16-11a sharing results with ad platforms: yes or no

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-11a part 11a-1 (PADR-014, 029, 035, 101): a person's "yes" or "no" to sharing their results with ad platforms.
--  * contact.ad_sharing: APPEND-ONLY for crm_app (select and insert; no update, no delete), as contact.consent. It names the
--    person, never a phone or an e-mail, so the choice stays when a number is removed or changed. One row per choice, with a
--    short source code (`staff`, `merge`, `meta_lead_form`, `website_form`, `webhook`) and an id as evidence, never text.
--    The newest record of the person decides; on equal times a "no" wins (src/modules/contact/ad-sharing.ts). `confirmed`
--    false: a "yes" that came from a form, a lead or a webhook for a person whose answer was "no" (anybody who knows a phone can
--    send one). It is kept with the person for staff to see and never counts; staff confirm it by recording a "yes". Only a
--    "yes" can be unconfirmed (a check). Only the
--    erasure role deletes a person's rows (crm_eraser: the id and the person, and delete), as in 000020 for consent; the
--    offboarding role gets its delete right from protect_tenant_table.
--  * inbound.form_field_map: a ticked box may be mapped to `ad_sharing` (`{choice: yes | no}`). The check of 000086 is found
--    by its name and its definition and replaced in ONE alter table by a wider one that keeps every kind (`visit` too).
-- Expand only and re-runnable. Code of schema 90 keeps working: it never reads the new table, and a map row of the new kind is
-- one its parseTarget does not know, so it treats it as no mapping: the answer is listed, never mis-filed, but the choice is
-- NOT recorded, and mapping the field again does not catch it up. So: workers before the API, and see deploy-release.md before
-- a program goes back below 91.
-- Locks, in the order lead intake takes them (the map, then the contacts), so the two cannot deadlock. The new check on
-- inbound.form_field_map takes an ACCESS EXCLUSIVE lock and reads the table once under it: a table of the business's settings (a
-- few rows per form), so it is checked at once. CREATE TABLE with its two foreign keys takes a SHARE ROW EXCLUSIVE lock on
-- platform.tenant and contact.contact: reads go on, writes to both wait until the commit (moments: the new table is empty and
-- the map is small). Give up loudly rather than queue.
set local lock_timeout = '5s';

-- inbound.form_field_map: the kind `ad_sharing` joins the kinds of 000086
do $m16_11a_kind$
declare
  def text;
begin
  select pg_get_constraintdef(k.oid) into def
    from pg_constraint k
   where k.conrelid = 'inbound.form_field_map'::regclass and k.conname = 'form_field_map_kind_known' and k.contype = 'c';
  if def is not null and def like '%''ad_sharing''%' then
    return;
  end if;
  if def is distinct from
     'CHECK ((kind = ANY (ARRAY[''contact''::text, ''inquiry_field''::text, ''location''::text, ''ignore''::text, ''consent''::text, ''visit''::text])))'
  then
    raise exception 'm16-11a: form_field_map_kind_known reads %; compare it with 000086', coalesce(def, 'nothing');
  end if;
  alter table inbound.form_field_map
    drop constraint form_field_map_kind_known,
    add constraint form_field_map_kind_known
      check (kind in ('contact', 'inquiry_field', 'location', 'ignore', 'consent', 'visit', 'ad_sharing'));
end
$m16_11a_kind$;

do $m16_11a$
begin
  if to_regclass('contact.ad_sharing') is not null then
    return;
  end if;

  create table contact.ad_sharing (
    tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id            uuid default uuidv7(),
    contact_id    uuid not null,
    choice        text not null check (choice in ('yes', 'no')),
    -- a short code as for consent; evidence is an id or code, never text
    source        text not null check (source ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
    evidence_ref  text check (evidence_ref ~ '^[A-Za-z0-9_.:-]{1,64}$'),
    recorded_by   uuid,
    recorded_at   timestamptz not null,
    primary key (tenant_id, id),
    foreign key (tenant_id, contact_id) references contact.contact (tenant_id, id)
  );
  call platform.protect_tenant_table('contact.ad_sharing');
  -- the newest record of a person (and the foreign key)
  create index ad_sharing_contact_idx on contact.ad_sharing (tenant_id, contact_id, recorded_at desc, id desc);
end
$m16_11a$;

-- added apart from the table, so a database that ran an earlier draft of this file gets it too (metadata only: a constant default)
alter table contact.ad_sharing add column if not exists confirmed boolean not null default true;
do $m16_11a_confirmed$
begin
  if not exists (select 1 from pg_constraint where conname = 'ad_sharing_only_yes_unconfirmed'
                  and conrelid = 'contact.ad_sharing'::regclass) then
    alter table contact.ad_sharing
      add constraint ad_sharing_only_yes_unconfirmed check (choice = 'yes' or confirmed);
  end if;
end
$m16_11a_confirmed$;

revoke all on contact.ad_sharing from crm_app, crm_eraser;
grant select, insert on contact.ad_sharing to crm_app;
-- the erased person's records (clearErasedContact)
grant select (id, contact_id), delete on contact.ad_sharing to crm_eraser;

-- SUPPORTED_SCHEMA {min: 91, latest: 91}: the export, the merge, the erasure work and the move read contact.ad_sharing, which
-- schema 90 does not have (42P01 on 90).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 91';
