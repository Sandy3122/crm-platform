--! Previous: sha1:793e71d90378e6157ddeec53f3bbceba863a269c
--! Hash: sha1:674ec228664e8db91f44f5c1b3de95f68f01768c
--! Message: M17-22 notices to businesses, per-person dismissals and the notice mail log

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M17-22 (PADR-102 "notices to businesses"): our team writes a notice in the operator console; the CRM shows it as a banner
-- to the businesses it is for; staff dismiss it for themselves; optionally the admins of those businesses get it by e-mail.
-- Three new tables, nothing existing changes:
--  * platform.ops_notice (platform-scoped, no tenant_id, approved in tools/checks/db-catalog.ts): the notice our team wrote.
--    Plain text only (no control characters; the route also refuses HTML tags), a time window, and who it is for: everyone,
--    some plans, some countries, or chosen businesses (ids only). Never deleted: ending early sets ended_at. Read by the CRM
--    route inside the session's own tenant transaction, where the audience is matched against that tenant's own row and plan
--    (src/platform/notices); written only by the ops routes (withPlatform). No personal data: codes, ids, times and the text.
--  * platform.ops_notice_dismissal (tenant table, standard row security): one person (identity) dismissed one notice in this
--    business. The identity comes from the session, never from the request.
--  * platform.ops_notice_mail (tenant table, standard row security): this business's admins were queued the notice's e-mail;
--    the primary key makes it once per business per notice.
-- Committed as 000106 (after 000105), with SUPPORTED_SCHEMA { min: 106, latest: 106 } in
-- src/platform/db/schema-version.ts. Expand only and re-runnable. Code of schema 105 never reads the new tables. CREATE TABLE with its foreign keys takes a SHARE
-- ROW EXCLUSIVE lock on platform.tenant and platform.operator for moments. Give up loudly rather than queue.
set local lock_timeout = '5s';

do $m17_22$
begin
  if to_regclass('platform.ops_notice') is null then
    create table platform.ops_notice (
      id             uuid primary key default uuidv7(),
      title          text not null check (char_length(title) between 1 and 120 and title = btrim(title) and title !~ '[[:cntrl:]]'),
      -- new lines are allowed in the text, no other control character
      body           text not null check (char_length(body) between 1 and 2000 and body !~ '[\x01-\x09\x0b-\x1f\x7f]'),
      starts_at      timestamptz not null,
      ends_at        timestamptz not null,
      audience       text not null check (audience in ('all', 'plan', 'country', 'businesses')),
      plan_codes     text[] not null default '{}',
      country_codes  text[] not null default '{}',
      business_ids   uuid[] not null default '{}',
      email_admins   boolean not null default false,
      created_at     timestamptz not null,
      created_by     uuid not null references platform.operator (id),
      updated_at     timestamptz not null,
      updated_by     uuid not null references platform.operator (id),
      ended_at       timestamptz,
      ended_by       uuid references platform.operator (id),
      constraint ops_notice_window check (ends_at > starts_at),
      constraint ops_notice_ended_by check ((ended_at is null) = (ended_by is null)),
      -- exactly the list its audience names, at least one entry
      constraint ops_notice_audience_shape check (
        (audience = 'all' and cardinality(plan_codes) = 0 and cardinality(country_codes) = 0 and cardinality(business_ids) = 0)
        or (audience = 'plan' and cardinality(plan_codes) between 1 and 50 and cardinality(country_codes) = 0 and cardinality(business_ids) = 0)
        or (audience = 'country' and cardinality(country_codes) between 1 and 250 and cardinality(plan_codes) = 0 and cardinality(business_ids) = 0)
        or (audience = 'businesses' and cardinality(business_ids) between 1 and 500 and cardinality(plan_codes) = 0 and cardinality(country_codes) = 0)
      ),
      -- a NULL element is written as '?' (array_to_string would skip it), so it fails the pattern
      constraint ops_notice_plan_codes check (array_to_string(plan_codes, ',', '?') ~ '^([a-z0-9_]{1,32}(,|$))*$'),
      constraint ops_notice_country_codes check (array_to_string(country_codes, ',', '?') ~ '^([A-Z]{2}(,|$))*$'),
      constraint ops_notice_business_ids check (array_position(business_ids, null) is null)
    );
    create index ops_notice_open on platform.ops_notice (ends_at) where ended_at is null;
    comment on table platform.ops_notice is
      'M17-22/PADR-102: a notice our team shows to businesses (plain text, a window, an audience of codes or ids); never deleted';
  end if;

  if to_regclass('platform.ops_notice_dismissal') is null then
    create table platform.ops_notice_dismissal (
      tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
      notice_id     uuid not null references platform.ops_notice (id),
      identity_id   uuid not null,
      dismissed_at  timestamptz not null,
      primary key (tenant_id, notice_id, identity_id)
    );
    -- row security forced with the standard policy; the deletion role may delete (offboarding)
    call platform.protect_tenant_table('platform.ops_notice_dismissal');
    comment on table platform.ops_notice_dismissal is
      'M17-22: one person dismissed one platform notice in this business (identity from the session)';
  end if;

  if to_regclass('platform.ops_notice_mail') is null then
    create table platform.ops_notice_mail (
      tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
      notice_id    uuid not null references platform.ops_notice (id),
      enqueued_at  timestamptz not null,
      primary key (tenant_id, notice_id)
    );
    call platform.protect_tenant_table('platform.ops_notice_mail');
    comment on table platform.ops_notice_mail is
      'M17-22: the admins of this business were queued the e-mail of one platform notice (once per business)';
  end if;
end
$m17_22$;

-- rights (outside the guards, so a re-run sets them again): the application role reads and writes notices and never deletes
-- one; it reads and adds dismissals and mail claims of its own tenant only (row security), never changes or deletes them.
-- Accepted (security review 2026-12-26): crm_app can read every notice row, business_ids included, inside any tenant
-- transaction (the banner read matches there); the CRM route answers only this business's notices and no audience data.
revoke all on platform.ops_notice from crm_app;
grant select, insert on platform.ops_notice to crm_app;
grant update (title, body, starts_at, ends_at, audience, plan_codes, country_codes, business_ids, email_admins, updated_at,
              updated_by, ended_at, ended_by) on platform.ops_notice to crm_app;
revoke all on platform.ops_notice_dismissal from crm_app;
grant select, insert on platform.ops_notice_dismissal to crm_app;
revoke all on platform.ops_notice_mail from crm_app;
grant select, insert on platform.ops_notice_mail to crm_app;

-- ============================================================================================================================
-- Schema 106 (SUPPORTED_SCHEMA { min: 106, latest: 106 }): the notice routes, the CRM banner read and the notice mail kind
-- read and write platform.ops_notice, ops_notice_dismissal and ops_notice_mail (42P01 on 105).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 106';
