--! Previous: sha1:0deb97298634fda237073be75e4c796e20931b03
--! Hash: sha1:b2abc0db10b586bb537283568785156d8a4497b0
--! Message: M17-12/13 online payments: provider settings, links, subscriptions, callback log and decision-due entries

-- Write the migration here. Expand/contract only (PADR-025).
--
-- M17-12 + M17-13 (PADR-097 amendment 1, 05f §51): Razorpay and Stripe behind the payment port. Six platform-scoped tables
-- (no tenant_id, no row level security), read and written only by the application role crm_app through src/platform/billing:
-- the ops routes (withPlatform), the provider callbacks on the public API and the billing work kinds. A business is named by
-- business_id (platform.tenant, whose rows are never deleted), like platform.operator_action. Codes, ids, amounts in integer
-- minor units and times only: no card data, no names, no addresses, no provider payload is ever stored.
--
--  * payment_provider_setting: one row per provider, OFF by default (§51 point 2). The keys live in the secret store under the
--    platform owner; the row keeps only the two opaque references (never the values; the columns avoid the words secret and
--    credential on purpose: the per-business orphan census of src/app/secret-references.ts must not read platform references).
--  * business_payment_provider: an owner's choice of provider for one business; without a row: rupees -> razorpay, else stripe.
--  * payment_link: OUR row for each hosted payment link, made BEFORE the provider is called (§51 point 7: a callback finds the
--    business from this row, matched by the provider's link id, never from the payload).
--  * payment_subscription: OUR row for each automatic renewal (M17-13); one live row per business.
--  * payment_provider_event: each accepted callback once per provider and provider event id (unique); normalised ids and the
--    amount only. Add-only apart from the outcome its work item writes once.
--  * payment_attention: what puts a business on the decision-due list (a failed charge, an amount that does not match, a
--    payment twice...); never changes the business's state (PADR-097 point 6). Cleared, never deleted.
-- Expand only: new tables that an older release neither reads nor writes. Give up loudly rather than queue.
set local lock_timeout = '5s';

do $m17_12$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.payment_provider_setting') is null then
    create table platform.payment_provider_setting (
      provider      text primary key check (provider in ('razorpay', 'stripe')),
      enabled       boolean not null default false,
      mode          text not null default 'test' check (mode in ('test', 'live')),
      -- references into the secret store, never a value. This CHECK is deliberately loose (lower-case letters, digits,
      -- dots and underscores): the exact reference form is checked in src/platform/billing/provider-keys.ts, because a CHECK
      -- naming that form would put these platform columns in the per-business secret orphan census
      api_key_ref   text check (api_key_ref ~ '^[a-z0-9_.]{20,120}$'),
      hook_key_ref  text check (hook_key_ref ~ '^[a-z0-9_.]{20,120}$'),
      changed_at    timestamptz not null,
      changed_by    uuid references platform.operator (id),
      -- a provider can only be on with both keys stored
      constraint payment_provider_on_needs_keys check (not enabled or (api_key_ref is not null and hook_key_ref is not null))
    );
    comment on table platform.payment_provider_setting is
      'M17-12/PADR-097 amendment 1: Razorpay and Stripe, off by default; secret-store references only, never a key';
    grant select, insert on platform.payment_provider_setting to crm_app;
    grant update (enabled, mode, api_key_ref, hook_key_ref, changed_at, changed_by) on platform.payment_provider_setting to crm_app;
  end if;

  if to_regclass('platform.business_payment_provider') is null then
    create table platform.business_payment_provider (
      business_id  uuid primary key references platform.tenant (id),
      provider     text not null check (provider in ('razorpay', 'stripe')),
      changed_at   timestamptz not null,
      changed_by   uuid references platform.operator (id)
    );
    comment on table platform.business_payment_provider is
      'M17-12/PADR-097 amendment 1 point 4: an owner''s choice of provider for one business (default by currency)';
    grant select, insert on platform.business_payment_provider to crm_app;
    grant update (provider, changed_at, changed_by) on platform.business_payment_provider to crm_app;
  end if;

  if to_regclass('platform.payment_link') is null then
    create table platform.payment_link (
      id                uuid primary key default uuidv7(),
      business_id       uuid not null references platform.tenant (id),
      -- the business's bundle (platform.tenant_bundle, a tenant table: no foreign key across)
      bundle_id         uuid not null,
      provider          text not null check (provider in ('razorpay', 'stripe')),
      provider_link_id  text check (provider_link_id ~ '^[A-Za-z0-9_]{1,64}$'),
      amount_minor      bigint not null check (amount_minor > 0),
      currency          text not null check (currency ~ '^[A-Z]{3}$'),
      state             text not null default 'requested'
                        check (state in ('requested', 'open', 'paid', 'mismatch', 'failed', 'cancelled')),
      -- the provider's hosted page (https only); no personal data
      url               text check (char_length(url) <= 512 and url ~ '^https://[A-Za-z0-9.-]+/[A-Za-z0-9_./?=&%-]*$'),
      failure_code      text check (failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
      payment_id        text check (payment_id ~ '^[A-Za-z0-9_]{1,64}$'),
      created_at        timestamptz not null,
      created_by        uuid references platform.operator (id),
      updated_at        timestamptz not null,
      paid_at           timestamptz,
      constraint payment_link_open_has_id check (state in ('requested', 'failed') or provider_link_id is not null),
      -- a paid time exactly when money arrived on it (paid, or a wrong amount kept for a person)
      constraint payment_link_paid_when check ((state in ('paid', 'mismatch')) = (paid_at is not null))
    );
    create unique index payment_link_provider_id on platform.payment_link (provider, provider_link_id)
      where provider_link_id is not null;
    -- one link being made or open per bundle at a time
    create unique index payment_link_one_open on platform.payment_link (bundle_id) where state in ('requested', 'open');
    create index payment_link_business on platform.payment_link (business_id, created_at desc);
    comment on table platform.payment_link is
      'M17-12/PADR-097 amendment 1 point 5: our row for each hosted payment link; callbacks find the business here';
    grant select, insert on platform.payment_link to crm_app;
    grant update (state, provider_link_id, url, failure_code, payment_id, updated_at, paid_at) on platform.payment_link to crm_app;
  end if;

  if to_regclass('platform.payment_subscription') is null then
    create table platform.payment_subscription (
      id                        uuid primary key default uuidv7(),
      business_id               uuid not null references platform.tenant (id),
      provider                  text not null check (provider in ('razorpay', 'stripe')),
      term_months               smallint not null check (term_months in (3, 6, 12)),
      amount_minor              bigint not null check (amount_minor > 0),
      currency                  text not null check (currency ~ '^[A-Z]{3}$'),
      -- Stripe: the payment link that starts the subscription; Razorpay: none
      provider_link_id          text check (provider_link_id ~ '^[A-Za-z0-9_]{1,64}$'),
      provider_subscription_id  text check (provider_subscription_id ~ '^[A-Za-z0-9_]{1,64}$'),
      state                     text not null default 'requested'
                                check (state in ('requested', 'awaiting_customer', 'active', 'past_due', 'cancel_requested',
                                                 'cancelled', 'failed')),
      url                       text check (char_length(url) <= 512 and url ~ '^https://[A-Za-z0-9.-]+/[A-Za-z0-9_./?=&%-]*$'),
      failure_code              text check (failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
      created_at                timestamptz not null,
      created_by                uuid references platform.operator (id),
      updated_at                timestamptz not null,
      last_charged_at           timestamptz,
      cancelled_at              timestamptz,
      constraint payment_subscription_cancelled_when check ((state = 'cancelled') = (cancelled_at is not null))
    );
    create unique index payment_subscription_provider_id on platform.payment_subscription (provider, provider_subscription_id)
      where provider_subscription_id is not null;
    create unique index payment_subscription_provider_link on platform.payment_subscription (provider, provider_link_id)
      where provider_link_id is not null;
    -- automatic renewal is one switch per business: one live subscription at a time
    create unique index payment_subscription_one_live on platform.payment_subscription (business_id)
      where state in ('requested', 'awaiting_customer', 'active', 'past_due', 'cancel_requested');
    comment on table platform.payment_subscription is
      'M17-13/PADR-097 amendment 1 point 6: our row for each automatic renewal, off by default, one live row per business';
    grant select, insert on platform.payment_subscription to crm_app;
    grant update (state, provider_link_id, provider_subscription_id, url, failure_code, updated_at, last_charged_at, cancelled_at)
      on platform.payment_subscription to crm_app;
  end if;

  if to_regclass('platform.payment_provider_event') is null then
    create table platform.payment_provider_event (
      id                        uuid primary key default uuidv7(),
      provider                  text not null check (provider in ('razorpay', 'stripe')),
      event_id                  text not null check (event_id ~ '^[A-Za-z0-9_]{1,64}$'),
      event_type                text not null check (event_type ~ '^[a-z][a-z_.]{1,63}$'),
      -- what the event means for us (src/platform/billing/online.ts)
      kind                      text not null check (kind in ('link_paid', 'charge_paid', 'charge_failed', 'subscription_bound',
                                                              'subscription_active', 'subscription_ended')),
      received_at               timestamptz not null,
      -- from OUR link or subscription row; null when no row of ours matched (nothing is recorded then)
      business_id               uuid references platform.tenant (id),
      link_id                   uuid references platform.payment_link (id),
      subscription_id           uuid references platform.payment_subscription (id),
      payment_id                text check (payment_id ~ '^[A-Za-z0-9_]{1,64}$'),
      provider_subscription_id  text check (provider_subscription_id ~ '^[A-Za-z0-9_]{1,64}$'),
      amount_minor              bigint check (amount_minor >= 0),
      currency                  text check (currency ~ '^[A-Z]{3}$'),
      outcome                   text check (outcome ~ '^[a-z][a-z0-9_]{0,63}$'),
      processed_at              timestamptz,
      constraint payment_provider_event_once unique (provider, event_id),
      constraint payment_provider_event_outcome_once check ((outcome is null) = (processed_at is null))
    );
    create index payment_provider_event_business on platform.payment_provider_event (business_id, received_at desc)
      where business_id is not null;
    -- one payment is one event, whatever event id it arrives under (Razorpay's event id travels in a header the signature
    -- does not cover; Stripe sends a payment as more than one event type)
    create unique index payment_provider_event_one_payment on platform.payment_provider_event (provider, kind, payment_id)
      where kind in ('link_paid', 'charge_paid') and payment_id is not null;
    create index payment_provider_event_link on platform.payment_provider_event (link_id) where link_id is not null;
    create index payment_provider_event_subscription on platform.payment_provider_event (subscription_id)
      where subscription_id is not null;
    comment on table platform.payment_provider_event is
      'M17-12/PADR-097 amendment 1 point 7: each signed provider callback once per provider event id; ids and amount only';
    grant select, insert on platform.payment_provider_event to crm_app;
    grant update (outcome, processed_at) on platform.payment_provider_event to crm_app;
  end if;

  if to_regclass('platform.payment_attention') is null then
    create table platform.payment_attention (
      id               uuid primary key default uuidv7(),
      business_id      uuid not null references platform.tenant (id),
      reason           text not null check (reason in ('charge_failed', 'amount_mismatch', 'paid_twice',
                                                       'charge_after_cancel', 'bundle_changed', 'unmatched_payment',
                                                       'mode_mismatch')),
      provider         text not null check (provider in ('razorpay', 'stripe')),
      event_id         uuid references platform.payment_provider_event (id),
      subscription_id  uuid references platform.payment_subscription (id),
      link_id          uuid references platform.payment_link (id),
      created_at       timestamptz not null,
      cleared_at       timestamptz,
      cleared_by       uuid references platform.operator (id),
      clear_code       text check (clear_code ~ '^[a-z][a-z0-9_]{0,63}$'),
      constraint payment_attention_clear_has_code check ((cleared_at is null) = (clear_code is null))
    );
    create index payment_attention_open on platform.payment_attention (business_id) where cleared_at is null;
    create index payment_attention_event on platform.payment_attention (event_id) where event_id is not null;
    create index payment_attention_subscription on platform.payment_attention (subscription_id) where subscription_id is not null;
    create index payment_attention_link on platform.payment_attention (link_id) where link_id is not null;
    -- one open failed-charge entry per subscription (a second failure does not mail again)
    create unique index payment_attention_one_failed on platform.payment_attention (subscription_id)
      where cleared_at is null and reason = 'charge_failed';
    comment on table platform.payment_attention is
      'M17-12/13/PADR-097 point 6: a payment that needs a person''s decision; puts the business on decision-due, never changes its state';
    grant select, insert on platform.payment_attention to crm_app;
    grant update (cleared_at, cleared_by, clear_code) on platform.payment_attention to crm_app;
  end if;
end
$m17_12$ language plpgsql;

-- The callback log is add-only apart from the one outcome its work item writes: once processed, a row never changes again;
-- nothing deletes or truncates it, whatever the role (the grants already refuse crm_app).
create or replace function platform.payment_provider_event_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
  as $$
begin
  if tg_op <> 'UPDATE' then
    raise exception 'a provider event is recorded once' using errcode = '23514';
  end if;
  if old.processed_at is not null then
    raise exception 'a provider event is recorded once' using errcode = '23514';
  end if;
  -- the outcome and its time are the only columns that ever change
  if (to_jsonb(new) - 'outcome' - 'processed_at') is distinct from (to_jsonb(old) - 'outcome' - 'processed_at') then
    raise exception 'a provider event is recorded once' using errcode = '23514';
  end if;
  return new;
end
$$;
drop trigger if exists payment_provider_event_guard on platform.payment_provider_event;
create trigger payment_provider_event_guard before update or delete on platform.payment_provider_event
  for each row execute function platform.payment_provider_event_guard();
drop trigger if exists payment_provider_event_no_truncate on platform.payment_provider_event;
create trigger payment_provider_event_no_truncate before truncate on platform.payment_provider_event
  for each statement execute function platform.payment_provider_event_guard();

-- One online payment records one renewal bundle, whatever happens to the work items (the recorder names the provider and its
-- payment id). Partial, so the manual recorders (an operator's handle) are untouched. A small table: a short lock.
create unique index if not exists tenant_bundle_one_online_payment on platform.tenant_bundle (tenant_id, recorded_by)
  where recorded_by ~ '^(razorpay|stripe):';

-- ============================================================================================================================
-- 101 WHEN COMMITTED. SUPPORTED_SCHEMA {min: 101, latest: 101}: the billing work kinds, the payment callbacks and the decision-due
-- list read and write the six payment tables, which schema 100 does not have (42P01 on 100).
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 101';
