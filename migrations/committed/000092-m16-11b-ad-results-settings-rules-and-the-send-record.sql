--! Previous: sha1:d89d08910b2c228f11ff6a892933bd0505f24d6f
--! Hash: sha1:301228ba39651ce4560f2077f768392cfb6179eb
--! Message: m16-11b ad results: settings, rules and the send record

-- Write the migration here. Expand/contract only (PADR-025).

-- M16-11b part 11b-1 (PADR-005, 034, 049, 101): which results a business sends to an ad platform, and the record of each send.
-- A new schema `adresult` with four tenant tables. Nothing existing changes.
--  * adresult.setting: one row per business and platform (`meta`, `google`). The mode (`off`, `test`, `live`; off by default), the
--    moment it went live (`live_since`, set exactly when live) or into test (`test_since`), the switches for stages an automation set
--    and for the hashed phone and e-mail (all off), and the pace of the sender (`slow_until`, `next_send_at`, `last_accepted_at`).
--    No health here: that belongs to the connection (M16 C0). No secret and no account.
--  * adresult.location_switch: on or off per platform and Location. No row means "on".
--  * adresult.rule: "this event, then this platform event". `channel` (`main` or `whatsapp`), `event` (`lead_received`,
--    `stage_entered` with the business's own stage, `visit_booked`, `visit_attended`, `won`), `target` (the Meta event name, or
--    Google's `customer/conversion action`; typed by the business, trimmed, no control characters), the waiting time (0 to 6 days),
--    the value (none, a fixed amount, or a number field of the lead) and its currency. No code knows a stage name. Two rules may have
--    the same target. A stage, Location or field a rule names is never deleted by the product (retired or archived instead): the
--    rule then counts as switched off and shows a warning (src/modules/adresult/rules.ts), so no removal is ever refused.
--  * adresult.ad_result, the send record: ONE row per lead, platform and target (a unique key), also after the rule was
--    removed and added again, so a result is sent at most once. The channel (`main` or `whatsapp`) is a column: a row never
--    tried takes the newer one (a WhatsApp click id that arrives later), and the first attempt fixes it. `rule_id` has no
--    foreign key (a rule can be removed). `event_id` is the id the platform removes repeats by (64 hex; required while the
--    row may still be sent; emptied by an erasure). `turn` only goes up: an answer is written only by the turn that sent it
--    (`attempts` may be given back and is only shown). Once tried, a row that ended stays as it ended, except `refused` and
--    `tested`, which may go back to `waiting` ("Send again"; a test is no real send).
--    Checks: a lease exactly while `sending`, a finishing time exactly for a final state, a reason exactly for `refused`, `not_sent`
--    and `unknown`. No row is deleted by age: the row is the protection against a second send, and it is small.
-- Rights: crm_app reads and inserts all four; deletes only rules and Location switches; updates named columns only (never the
-- lead, platform or target of a record, never a tenant or a creation time). Offboarding deletes through crm_deleter
-- (protect_tenant_table). No other role. The erasure runs as crm_app inside the erasure (src/modules/adresult/erasure.ts).
-- Expand only and re-runnable. Code of schema 91 never reads the new schema. CREATE TABLE with its foreign keys takes a SHARE ROW
-- EXCLUSIVE lock on platform.tenant, platform.location, inquiry.stage, inquiry.inquiry and platform.field_definition for moments:
-- reads go on, writes to them wait until the commit. Give up loudly rather than queue.
set local lock_timeout = '5s';

do $m16_11b$
begin
  if to_regclass('adresult.ad_result') is not null then
    return;
  end if;

  create schema if not exists adresult;

  create table adresult.setting (
    tenant_id          uuid not null default platform.current_tenant_id() references platform.tenant (id),
    platform           text not null check (platform in ('meta', 'google')),
    mode               text not null default 'off' check (mode in ('off', 'test', 'live')),
    live_since         timestamptz,
    test_since         timestamptz,
    automation_stages  boolean not null default false,
    send_phone_hash    boolean not null default false,
    send_email_hash    boolean not null default false,
    slow_until         timestamptz,
    next_send_at       timestamptz,
    last_accepted_at   timestamptz,
    version            integer not null default 1 check (version >= 1),
    created_at         timestamptz not null default now(),
    updated_at         timestamptz not null default now(),
    primary key (tenant_id, platform),
    constraint setting_live_since_iff_live check ((mode = 'live') = (live_since is not null)),
    constraint setting_test_since_only_in_test check (mode = 'test' or test_since is null)
  );
  call platform.protect_tenant_table('adresult.setting');

  create table adresult.location_switch (
    tenant_id    uuid not null default platform.current_tenant_id() references platform.tenant (id),
    platform     text not null check (platform in ('meta', 'google')),
    location_id  uuid not null,
    enabled      boolean not null,
    changed_at   timestamptz not null,
    primary key (tenant_id, platform, location_id),
    -- composite keys: a foreign key check ignores RLS, so a plain id could point into another tenant
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id)
  );
  call platform.protect_tenant_table('adresult.location_switch');
  create index location_switch_location_idx on adresult.location_switch (tenant_id, location_id);

  create table adresult.rule (
    tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id              uuid default uuidv7(),
    platform        text not null check (platform in ('meta', 'google')),
    channel         text not null default 'main' check (channel in ('main', 'whatsapp')),
    location_id     uuid,
    event           text not null,
    stage_id        uuid,
    target          text not null,
    wait_minutes    integer not null default 1440 check (wait_minutes between 0 and 8640),
    value_mode      text not null default 'none' check (value_mode in ('none', 'fixed', 'field')),
    value_amount    numeric(14, 2) check (value_amount >= 0),
    value_field_id  uuid,
    currency        text check (currency ~ '^[A-Z]{3}$'),
    enabled         boolean not null default false,
    on_since        timestamptz,
    version         integer not null default 1 check (version >= 1),
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    primary key (tenant_id, id),
    -- named: a later step that adds an event replaces it by its name
    constraint rule_event_known check (event in ('lead_received', 'stage_entered', 'visit_booked', 'visit_attended', 'won')),
    constraint rule_target_valid check (char_length(target) between 1 and 200 and target = btrim(target)
                                        and target !~ '[[:cntrl:]]'),
    constraint rule_stage_iff_stage_entered check ((event = 'stage_entered') = (stage_id is not null)),
    constraint rule_amount_iff_fixed check ((value_mode = 'fixed') = (value_amount is not null)),
    constraint rule_field_iff_field check ((value_mode = 'field') = (value_field_id is not null)),
    constraint rule_on_since_when_enabled check (not enabled or on_since is not null),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, stage_id) references inquiry.stage (tenant_id, id),
    foreign key (tenant_id, value_field_id) references platform.field_definition (tenant_id, id)
  );
  call platform.protect_tenant_table('adresult.rule');
  create index rule_platform_idx on adresult.rule (tenant_id, platform);
  create index rule_stage_idx on adresult.rule (tenant_id, stage_id) where stage_id is not null;
  create index rule_location_idx on adresult.rule (tenant_id, location_id) where location_id is not null;
  create index rule_value_field_idx on adresult.rule (tenant_id, value_field_id) where value_field_id is not null;

  create table adresult.ad_result (
    tenant_id         uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                uuid default uuidv7(),
    inquiry_id        uuid not null,
    platform          text not null check (platform in ('meta', 'google')),
    channel           text not null default 'main' check (channel in ('main', 'whatsapp')),
    target            text not null,
    event             text not null,
    stage_id          uuid,
    rule_id           uuid,
    occurred_at       timestamptz not null,
    event_id          text check (event_id ~ '^[0-9a-f]{64}$'),
    state             text not null default 'waiting',
    reason            text,
    -- the platform's short code of a refusal; never its message
    provider_code     text check (provider_code ~ '^[A-Za-z0-9_.:-]{1,64}$'),
    attempts          integer not null default 0 check (attempts >= 0),
    turn              integer not null default 0 check (turn >= 0),
    next_attempt_at   timestamptz,
    lease_until       timestamptz,
    first_attempt_at  timestamptz,
    last_attempt_at   timestamptz,
    request_id        text check (request_id ~ '^[A-Za-z0-9_.:/-]{1,128}$'),
    value_sent        numeric(14, 2),
    currency_sent     text check (currency_sent ~ '^[A-Z]{3}$'),
    correction        text check (correction in ('due', 'sent', 'failed')),
    created_at        timestamptz not null default now(),
    finished_at       timestamptz,
    primary key (tenant_id, id),
    -- one per lead, platform and target: the channel is a column of the row, not part of the key
    constraint ad_result_one_per_lead unique (tenant_id, inquiry_id, platform, target),
    -- named: a later step that adds a state, a reason or an event replaces the check by its name
    constraint ad_result_state_known
      check (state in ('waiting', 'sending', 'checking', 'accepted', 'tested', 'refused', 'not_sent', 'unknown')),
    constraint ad_result_reason_known
      check (reason in ('no_click_id', 'opted_out', 'switched_off', 'too_old', 'before_live', 'erased', 'restored', 'imported',
                        'platform_blocked', 'platform_refused', 'corrected', 'automation_stage', 'no_answer', 'no_result_key')),
    constraint ad_result_event_known
      check (event in ('lead_received', 'stage_entered', 'visit_booked', 'visit_attended', 'won')),
    -- the same as a rule's target: the row keeps the name it was sent under
    constraint ad_result_target_valid check (char_length(target) between 1 and 200 and target = btrim(target)
                                             and target !~ '[[:cntrl:]]'),
    -- a row that may still be sent, or may have reached the platform, has the id the platform removes repeats by
    constraint ad_result_event_id_while_open check (state not in ('waiting', 'sending', 'checking') or event_id is not null),
    constraint ad_result_lease_iff_sending check ((state = 'sending') = (lease_until is not null)),
    constraint ad_result_finished_iff_final
      check ((state in ('accepted', 'tested', 'refused', 'not_sent', 'unknown')) = (finished_at is not null)),
    constraint ad_result_reason_iff_not_sent check ((state in ('refused', 'not_sent', 'unknown')) = (reason is not null)),
    constraint ad_result_stage_of_stage_entered check (event <> 'stage_entered' or stage_id is not null),
    foreign key (tenant_id, inquiry_id) references inquiry.inquiry (tenant_id, id),
    foreign key (tenant_id, stage_id) references inquiry.stage (tenant_id, id)
  );
  call platform.protect_tenant_table('adresult.ad_result');
  -- the sender's turn: the next due row, a row whose lease ended, a row the platform still checks
  create index ad_result_waiting_idx on adresult.ad_result (tenant_id, platform, next_attempt_at) where state = 'waiting';
  create index ad_result_sending_idx on adresult.ad_result (tenant_id, platform, lease_until) where state = 'sending';
  create index ad_result_checking_idx on adresult.ad_result (tenant_id, platform, next_attempt_at) where state = 'checking';
  -- the log, newest first, and the daily alert
  create index ad_result_log_idx on adresult.ad_result (tenant_id, platform, state, id desc);
  create index ad_result_finished_idx on adresult.ad_result (tenant_id, platform, finished_at);
  create index ad_result_stage_idx on adresult.ad_result (tenant_id, stage_id) where stage_id is not null;
end
$m16_11b$;

-- Defense in depth inside the grants (as message_stub_guard of 000026): the fence only goes up; once a first attempt was made
-- the channel and the first attempt are fixed, and a final state (accepted, tested, refused, not_sent, unknown) never changes
-- again (its reason and finishing time neither), except that a refused or only tested result may wait again; the event id is
-- only ever emptied (by an erasure), never changed to another one. Emptying the ids and changing `correction` stay possible.
-- A fixed search path: the function names only pg_catalog.
create or replace function adresult.ad_result_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if new.turn < old.turn then
    raise exception 'an ad result''s turn only goes up' using errcode = '23514';
  end if;
  if old.first_attempt_at is not null then
    if new.first_attempt_at is distinct from old.first_attempt_at then
      raise exception 'an ad result''s first attempt is never changed' using errcode = '23514';
    end if;
    if new.channel is distinct from old.channel then
      raise exception 'an ad result''s channel is fixed by its first attempt' using errcode = '23514';
    end if;
    -- two ways out, both back to waiting with the same row and id: "Send again" for a refused result (the platform did not
    -- count it), and a result that was only tested. Never accepted or unknown: those could count twice.
    if old.state in ('accepted', 'tested', 'refused', 'not_sent', 'unknown')
       and not (old.state in ('refused', 'tested') and new.state = 'waiting')
       and (new.state is distinct from old.state or new.reason is distinct from old.reason
            or new.finished_at is distinct from old.finished_at) then
      raise exception 'a tried ad result that ended stays as it ended' using errcode = '23514';
    end if;
  end if;
  if new.event_id is distinct from old.event_id and new.event_id is not null then
    raise exception 'an ad result''s event id is only ever emptied' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists ad_result_guard on adresult.ad_result;
create trigger ad_result_guard before update on adresult.ad_result
  for each row execute function adresult.ad_result_guard();

-- Repeatable as written (the grants are outside the guard on purpose).
grant usage on schema adresult to crm_app;
revoke all on adresult.setting, adresult.location_switch, adresult.rule, adresult.ad_result from crm_app;
grant select, insert on adresult.setting, adresult.location_switch, adresult.rule, adresult.ad_result to crm_app;
grant delete on adresult.rule, adresult.location_switch to crm_app;
grant update (mode, live_since, test_since, automation_stages, send_phone_hash, send_email_hash, slow_until, next_send_at,
  last_accepted_at, version, updated_at) on adresult.setting to crm_app;
grant update (enabled, changed_at) on adresult.location_switch to crm_app;
grant update (channel, location_id, event, stage_id, target, wait_minutes, value_mode, value_amount, value_field_id, currency,
  enabled, on_since, version, updated_at) on adresult.rule to crm_app;
grant update (channel, event, stage_id, rule_id, occurred_at, event_id, state, reason, provider_code, attempts, turn,
  next_attempt_at, lease_until, first_attempt_at, last_attempt_at, request_id, value_sent, currency_sent, correction,
  finished_at) on adresult.ad_result to crm_app;

-- SUPPORTED_SCHEMA {min: 92, latest: 92}: the export, the restore, the move and the erasure read the schema adresult, which schema
-- 91 does not have (42P01 on 91).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 92';
