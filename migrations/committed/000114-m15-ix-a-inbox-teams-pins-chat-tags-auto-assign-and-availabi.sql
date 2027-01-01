--! Previous: sha1:bacc6ef4b53bd79d3e7b2397131bd2a48220c9a4
--! Hash: sha1:996b4dc17dd4b89041b73707ab1d243bbb2b6f1e
--! Message: m15-ix-a inbox teams, pins, chat tags, auto assign and availability

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M15-IX group A (owner decisions 2027-01-01, PADR-109 being drafted): the staff inbox's assignment features, like the Gallabox
-- inbox. Expand only and re-runnable; new tables and one new nullable column, no backfill, nothing an older build reads.
--  * conversation.team and conversation.team_member: teams of staff a chat can be given to (conversation.assignee_team_id).
--  * conversation.conversation_pin: a person's own pinned chats.
--  * conversation.chat_tag and conversation.conversation_tag: the business's closed list of chat tags, and the tags on a chat.
--    A tag's label is business configuration (like a contact tag's) and never goes to the feed, an event, the audit or a log.
--  * conversation.auto_assign_rule: automatic sharing of new chats per Location (off or round-robin, optionally among one team).
--    No foreign key to platform.location on purpose (as platform.referral_adjustment): the rule of a deleted Location is never
--    read again, and the Location delete does not need to know it. The Location is checked in code, under the tenant's RLS.
--  * conversation.agent_availability: a person's "available" switch for the automatic sharing (no row = available).
--  * conversation.auto_assign_turn: each person's last automatic turn per Location (the rotation reads this small table, not
--    the audit log), written in the same transaction as each automatic assignment. No foreign key to platform.location (as
--    auto_assign_rule).
-- When a Membership ends, the removal's transaction deletes that person's team_member, agent_availability and
-- auto_assign_turn rows, so a person who rejoins comes back with nothing (PADR-039).
-- The message preview in the list is a tenant parameter (inbox.message_preview), read live from the newest message row: no
-- message text is copied anywhere.
-- The build asks `platform.schema_version() >= 114` (inboxReady) before it reads or writes any of these, and answers 503 on the
-- new routes below it, so SUPPORTED_SCHEMA.min stays 108. The new column is read through selectAll only.
-- Locks: ADD COLUMN without a default changes the catalogue only; the foreign key on it is added NOT VALID and validated in the
-- same transaction (every row is null, so the check is instant). Every deployment holds one small business (as 000109).
set local lock_timeout = '5s';

-- ---- teams --------------------------------------------------------------------------------------------------------------------
create table if not exists conversation.team (
  tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id         uuid not null default uuidv7(),
  name       text not null check (length(name) between 1 and 60),
  version    integer not null default 1 check (version >= 1),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  primary key (tenant_id, id)
);
create unique index if not exists team_name_uq on conversation.team (tenant_id, lower(name));

create table if not exists conversation.team_member (
  tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
  team_id       uuid not null,
  membership_id uuid not null,
  added_at      timestamptz not null,
  primary key (tenant_id, team_id, membership_id),
  foreign key (tenant_id, team_id) references conversation.team (tenant_id, id),
  foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id)
);
create index if not exists team_member_membership_idx on conversation.team_member (tenant_id, membership_id);

-- ---- the team a chat is given to ----------------------------------------------------------------------------------------------
alter table conversation.conversation add column if not exists assignee_team_id uuid;
do $m15_ix_team_fk$
begin
  if not exists (select 1 from pg_constraint where conname = 'conversation_assignee_team_fkey'
                                               and conrelid = 'conversation.conversation'::regclass) then
    alter table conversation.conversation add constraint conversation_assignee_team_fkey
      foreign key (tenant_id, assignee_team_id) references conversation.team (tenant_id, id) not valid;
  end if;
end
$m15_ix_team_fk$;
alter table conversation.conversation validate constraint conversation_assignee_team_fkey;
create index if not exists conversation_assignee_team_idx on conversation.conversation (tenant_id, assignee_team_id)
  where assignee_team_id is not null;

-- ---- pins ---------------------------------------------------------------------------------------------------------------------
create table if not exists conversation.conversation_pin (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  membership_id   uuid not null,
  conversation_id uuid not null,
  pinned_at       timestamptz not null,
  primary key (tenant_id, membership_id, conversation_id),
  foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id),
  foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id)
);
create index if not exists conversation_pin_conversation_idx on conversation.conversation_pin (tenant_id, conversation_id);

-- ---- chat tags ----------------------------------------------------------------------------------------------------------------
create table if not exists conversation.chat_tag (
  tenant_id  uuid not null default platform.current_tenant_id() references platform.tenant (id),
  id         uuid not null default uuidv7(),
  label      text not null check (length(label) between 1 and 60),
  -- retired: it can no longer be added; chats that carry it keep it
  retired    boolean not null default false,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  primary key (tenant_id, id)
);
create unique index if not exists chat_tag_label_uq on conversation.chat_tag (tenant_id, lower(label));

create table if not exists conversation.conversation_tag (
  tenant_id       uuid not null default platform.current_tenant_id() references platform.tenant (id),
  conversation_id uuid not null,
  tag_id          uuid not null,
  added_at        timestamptz not null,
  primary key (tenant_id, conversation_id, tag_id),
  foreign key (tenant_id, conversation_id) references conversation.conversation (tenant_id, id),
  foreign key (tenant_id, tag_id) references conversation.chat_tag (tenant_id, id)
);
create index if not exists conversation_tag_by_tag on conversation.conversation_tag (tenant_id, tag_id, conversation_id);

-- ---- automatic sharing --------------------------------------------------------------------------------------------------------
create table if not exists conversation.auto_assign_rule (
  tenant_id   uuid not null default platform.current_tenant_id() references platform.tenant (id),
  location_id uuid not null,
  mode        text not null check (mode in ('off', 'round_robin')),
  -- only this team's members take turns; null = everybody who may see the Location
  team_id     uuid,
  updated_at  timestamptz not null,
  primary key (tenant_id, location_id),
  foreign key (tenant_id, team_id) references conversation.team (tenant_id, id)
);
create index if not exists auto_assign_rule_team_idx on conversation.auto_assign_rule (tenant_id, team_id)
  where team_id is not null;

create table if not exists conversation.agent_availability (
  tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
  membership_id uuid not null,
  available     boolean not null,
  updated_at    timestamptz not null,
  primary key (tenant_id, membership_id),
  foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id)
);

create table if not exists conversation.auto_assign_turn (
  tenant_id     uuid not null default platform.current_tenant_id() references platform.tenant (id),
  location_id   uuid not null,
  membership_id uuid not null,
  -- the time of this person's last automatic turn at the Location (the platform clock), and how many they had (ties)
  last_at       timestamptz not null,
  turns         integer not null default 1 check (turns >= 1),
  primary key (tenant_id, location_id, membership_id),
  foreign key (tenant_id, membership_id) references iam.membership (tenant_id, id)
);
create index if not exists auto_assign_turn_membership_idx on conversation.auto_assign_turn (tenant_id, membership_id);

-- row level security: enable, force and the standard policy (only once: the procedure creates the policy)
do $m15_ix_protect$
declare
  t text;
begin
  foreach t in array array['conversation.team', 'conversation.team_member', 'conversation.conversation_pin',
                           'conversation.chat_tag', 'conversation.conversation_tag', 'conversation.auto_assign_rule',
                           'conversation.agent_availability', 'conversation.auto_assign_turn'] loop
    if not exists (select 1 from pg_policy where polrelid = t::regclass and polname = 'tenant_isolation') then
      execute format('call platform.protect_tenant_table(%L)', t);
    end if;
  end loop;
end
$m15_ix_protect$;

-- ---- grants (repeatable as written) -------------------------------------------------------------------------------------------
revoke all on conversation.team, conversation.team_member, conversation.conversation_pin, conversation.chat_tag,
  conversation.conversation_tag, conversation.auto_assign_rule, conversation.agent_availability,
  conversation.auto_assign_turn from crm_app;
grant select, insert, delete on conversation.team to crm_app;
grant update (name, version, updated_at) on conversation.team to crm_app;
grant select, insert, delete on conversation.team_member to crm_app;
grant update (assignee_team_id) on conversation.conversation to crm_app;
grant select, insert, delete on conversation.conversation_pin to crm_app;
-- a tag is created, renamed or retired; nothing deletes one (a chat that carries it keeps it)
grant select, insert on conversation.chat_tag to crm_app;
grant update (label, retired, updated_at) on conversation.chat_tag to crm_app;
grant select, insert, delete on conversation.conversation_tag to crm_app;
grant select, insert, delete on conversation.auto_assign_rule to crm_app;
grant update (mode, team_id, updated_at) on conversation.auto_assign_rule to crm_app;
-- delete: only the removal of the person's Membership deletes their switch
grant select, insert, delete on conversation.agent_availability to crm_app;
grant update (available, updated_at) on conversation.agent_availability to crm_app;
-- delete: only the removal of the person's Membership deletes their turns
grant select, insert, delete on conversation.auto_assign_turn to crm_app;
grant update (last_at, turns) on conversation.auto_assign_turn to crm_app;

-- Schema 114 (SUPPORTED_SCHEMA { min: 108, latest: 114 }).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 114';
