--! Previous: sha1:9fce1cd17f94e3c84bddec8b3c38fc18508a7d4e
--! Hash: sha1:0505824d1c2e24e5a09b64bc0d3bf79f69b8260a

-- M0 foundation, part 2: provisioning can create and activate a tenant without reading tenant data
-- (PADR-021); idempotency records are inserted first and completed in the same transaction (PADR-013).

-- The provisioner works inside the new tenant's context and sees only that tenant's id and state.
-- current.sql re-runs on every edit in watch mode, so every statement here is safe to repeat.
drop policy if exists provisioner_read_own on platform.tenant;
create policy provisioner_read_own on platform.tenant for select to crm_provisioner
  using (id = platform.current_tenant_id());
-- RESTRICTIVE: permissive policies are OR-ed, and tenant_self (all commands, every role) would otherwise
-- let the provisioner move its tenant to any state. A restrictive policy is AND-ed with it.
drop policy if exists provisioner_activate on platform.tenant;
create policy provisioner_activate on platform.tenant as restrictive for update to crm_provisioner
  using (id = platform.current_tenant_id() and state = 'provisioning')
  with check (state in ('provisioning', 'active'));
grant select (state) on platform.tenant to crm_provisioner;
grant update (state, state_changed_at) on platform.tenant to crm_provisioner;

-- Idempotency: the record is inserted at the start of the write's transaction (a concurrent duplicate
-- waits on it and is answered 409 request_in_progress), then completed with the response.
alter table platform.idempotency_record alter column response_status drop not null;
grant update (response_status, response_body) on platform.idempotency_record to crm_app;

-- Work items: failures counted apart from attempts. attempt increases on every claim (it is the
-- fencing token); failures increases only on a failed run, so rescheduling never exhausts retries.
alter table platform.work_item add column if not exists failures integer not null default 0;

-- Change feed retention (PADR-043: 30 days): entries up to purged_through_seq are gone, so a cursor
-- older than that answers 410 cursor_expired instead of silently skipping entries.
alter table platform.feed_state add column if not exists purged_through_seq bigint not null default 0;
grant delete on platform.change_entry to crm_app;
