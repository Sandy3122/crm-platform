--! Previous: sha1:31f0599806294cbf06f4d960551b25a7d5fb5313
--! Hash: sha1:7b38208eea021987e469ac77987ba71195bbd1d1
--! Message: unite sync: attention queue, external operations, booking sync state view, resource move guard, alert state

-- 000035 (in progress; M3-07 and M3-08). Expand only; guarded so it can run again.
set local lock_timeout = '5s';

-- M3-07: an appointment that Unite moves to another doctor moves its booking's resource. Until now a booking's
-- resource link was insert-only (a Scheduling booking changes resource only by cancel and book again, because the
-- double-booking constraint lives on the occupancy rows that hang on the link). An EXTERNAL booking has no
-- occupancy rows, so its link may move; the guard below makes that the only case: a link with occupancy rows can
-- never be moved, whoever asks.
grant update (resource_id) on platform.booking_resource to crm_app;

-- M3-08 and M3-09 (PADR-046, 047): the clinic's attention queue and the external write records. Guarded so it can run
-- again.
do $migration$
begin
  if to_regclass('platform.sync_attention_item') is not null then
    return;
  end if;

  -- One row per thing a person must look at: an appointment that went missing in Unite, a needs-attention case, a
  -- possible rebooking, an unknown status code ... The clinic owns the queue (PADR-046). Ids and codes only: no name,
  -- no PIN, no free text.
  create table platform.sync_attention_item (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null default uuidv7(),
    unite_connection_id   uuid not null,
    location_id           uuid not null,
    kind                  text not null check (kind in ('missing', 'needs_attention', 'possible_rebooking', 'unknown_status',
                                                        'bad_time', 'no_pin', 'reopened', 'attendance_reverted',
                                                        'operation_conflict', 'operation_unknown')),
    appointment_id        text not null check (length(appointment_id) between 1 and 100),
    booking_id            uuid,
    -- a possible rebooking names the other booking (the cancelled one, or the new one)
    related_booking_id    uuid,
    state                 text not null default 'open' check (state in ('open', 'resolved')),
    resolution            text check (resolution in ('dismissed', 'linked', 'restored', 'confirmed_gone', 'retried')),
    -- when a person must have looked at it (a missing appointment: before its reminder would go out)
    due_at                timestamptz,
    created_at            timestamptz not null default now(),
    updated_at            timestamptz not null default now(),
    resolved_at           timestamptz,
    resolved_by           uuid,
    version               integer not null default 1,
    primary key (tenant_id, id),
    check ((state = 'resolved') = (resolution is not null)),
    check ((state = 'resolved') = (resolved_at is not null)),
    foreign key (tenant_id, unite_connection_id) references platform.unite_connection (tenant_id, id),
    foreign key (tenant_id, location_id) references platform.location (tenant_id, id),
    foreign key (tenant_id, booking_id) references platform.booking (tenant_id, id),
    foreign key (tenant_id, related_booking_id) references platform.booking (tenant_id, id)
  );
  -- one open item per (connection, appointment, kind): a poll that sees the same thing again adds nothing
  create unique index sync_attention_item_one_open
    on platform.sync_attention_item (tenant_id, unite_connection_id, appointment_id, kind) where state = 'open';
  create index sync_attention_item_queue_idx
    on platform.sync_attention_item (tenant_id, location_id, state, kind, created_at);
  -- the booking sync-state view looks open items up by booking
  create index sync_attention_item_booking_idx
    on platform.sync_attention_item (tenant_id, booking_id) where state = 'open';
  call platform.protect_tenant_table('platform.sync_attention_item');

  -- The record of every write to Unite (PADR-047): created in the same transaction as the CRM change and the outbox
  -- entry, committed as `submitting` BEFORE the call (PADR-005). `appointment_key` is the Unite appointment id, or
  -- `new:<booking id>` for a create that has no id yet. At most one active operation per appointment.
  create table platform.external_operation (
    tenant_id             uuid not null default platform.current_tenant_id() references platform.tenant (id),
    id                    uuid not null default uuidv7(),
    unite_connection_id   uuid not null,
    booking_id            uuid not null,
    appointment_key       text not null check (length(appointment_key) between 1 and 120),
    kind                  text not null check (kind in ('create', 'reschedule', 'cancel', 'status_update')),
    state                 text not null default 'pending'
                          check (state in ('pending', 'submitting', 'applied_in_external', 'outcome_unknown',
                                           'needs_attention', 'abandoned')),
    attempts              integer not null default 0 check (attempts >= 0),
    -- what the CRM wanted, as ids, times and codes only (no name, no PIN): enough to reconcile and to retry
    change                jsonb not null default '{}'::jsonb,
    -- the fingerprint of the appointment as freshly read before the write (PADR-047 fresh-read protocol)
    fresh_fingerprint     text,
    error_code            text check (length(error_code) <= 64),
    correlation_id        uuid not null,
    created_at            timestamptz not null default now(),
    updated_at            timestamptz not null default now(),
    last_attempt_at       timestamptz,
    version               integer not null default 1,
    primary key (tenant_id, id),
    foreign key (tenant_id, unite_connection_id) references platform.unite_connection (tenant_id, id),
    foreign key (tenant_id, booking_id) references platform.booking (tenant_id, id)
  );
  create unique index external_operation_one_active
    on platform.external_operation (tenant_id, unite_connection_id, appointment_key)
    where state in ('pending', 'submitting', 'outcome_unknown');
  -- and at most one active operation per BOOKING: a create keeps its `new:<booking>` key after it succeeds, so the key
  -- alone would let a later write (keyed by the real appointment id) overlap an unknown create
  create unique index external_operation_one_active_per_booking
    on platform.external_operation (tenant_id, booking_id) where state in ('pending', 'submitting', 'outcome_unknown');
  create index external_operation_booking_idx on platform.external_operation (tenant_id, booking_id, state);
  call platform.protect_tenant_table('platform.external_operation');
end
$migration$;

-- M3-07: an appointment that Unite moves to another doctor moves its booking's resource (see the grant above).
create or replace function platform.booking_resource_move_guard() returns trigger
  language plpgsql
  as $$
begin
  if exists (select 1 from platform.resource_occupancy o where o.tenant_id = old.tenant_id and o.booking_resource_id = old.id) then
    raise exception 'a booking resource that holds occupancy rows cannot be moved: cancel and book again'
      using errcode = '23514';
  end if;
  return new;
end
$$;
-- the occupancy foreign key (tenant_id, booking_resource_id, resource_id) is the real guarantee (it also covers inactive
-- rows); this trigger only gives the clearer message, and only for a change of resource. `create or replace` takes a
-- lighter lock than drop and create on this hot table.
create or replace trigger booking_resource_move_guard
  before update of resource_id on platform.booking_resource
  for each row when (old.resource_id is distinct from new.resource_id)
  execute function platform.booking_resource_move_guard();

-- The sync state of a booking, read-only (PADR-047 `sync_state`): "waiting for Unite" while a write is open, then the
-- link's own state. A view that runs with the caller's rights, so row level security applies to the caller's tenant.
create or replace view platform.booking_sync_state with (security_invoker = true) as
  select l.tenant_id, l.booking_id, l.unite_connection_id,
         case
           when exists (select 1 from platform.external_operation o
                         where o.tenant_id = l.tenant_id and o.booking_id = l.booking_id
                           and o.state in ('pending', 'submitting', 'outcome_unknown')) then 'waiting_for_unite'
           when l.sync_state = 'needs_attention'
             or exists (select 1 from platform.sync_attention_item a
                         where a.tenant_id = l.tenant_id and a.booking_id = l.booking_id and a.state = 'open'
                           and a.kind in ('needs_attention', 'operation_conflict', 'operation_unknown')) then 'needs_attention'
           when l.sync_state = 'missing_in_external' then 'missing_in_external'
           else 'in_sync'
         end as sync_state
    from platform.booking_external_link l;

revoke all on platform.sync_attention_item, platform.external_operation from crm_app;
grant select, insert on platform.sync_attention_item, platform.external_operation to crm_app;
grant update (state, resolution, updated_at, resolved_at, resolved_by, version)
  on platform.sync_attention_item to crm_app;
grant update (state, attempts, change, fresh_fingerprint, error_code, updated_at, last_attempt_at, version)
  on platform.external_operation to crm_app;
grant select on platform.booking_sync_state to crm_app;

-- (the change feed already knows 'sync_attention_item' and 'external_operation': 000034)

-- M3-10 (PADR-046): "no complete snapshot in 30 minutes" raises ONE alert per Location, and clears when snapshots return.
-- This column remembers that the alert is up (set on the near window's row).
alter table platform.unite_window_state add column if not exists success_alert_at timestamptz;
grant update (success_alert_at) on platform.unite_window_state to crm_app;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 35';
