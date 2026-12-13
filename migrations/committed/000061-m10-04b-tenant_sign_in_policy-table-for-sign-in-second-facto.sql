--! Previous: sha1:da64417c1d34c3ad4d93a0baf29d94fed0f65cc7
--! Hash: sha1:782649d68cc2f3a79ed691178ac6302fdf719ba9
--! Message: M10-04b: tenant_sign_in_policy table for sign-in second-factor enforcement

-- Write the migration here. Expand/contract only (PADR-025).

-- M10-04b (PADR-091 Future Migration Path 1, PADR-071 Decisions 5/6): the tenant's sign-in policy, which the one
-- second-factor gate in the request pipeline (src/platform/http/auth.ts) reads on every gated request. Expand only: one
-- new small tenant table; an older release never reads it and keeps running. A missing row reads as ['email_otp'] (the
-- behaviour before this task: the e-mail code alone signs a person in).
--
-- required_methods: a session is satisfied when this list and the session's verified methods ({'email_otp'} plus the
-- kind of the stamp on THIS session) share at least one value. Only ['email_otp'] alone or a stronger-only list
-- (['totp'], ['passkey'], ['totp','passkey']) is meaningful: a list mixing email_otp with a stronger method would be
-- satisfied by the e-mail code alone, so it is refused (the route refuses it first with 400; the CHECK is the second net).
-- No DELETE grant: a tenant always has a way back to a value. lock_timeout is local to this transaction: the foreign keys
-- take locks on platform.tenant and iam.membership, and if one ever queued behind a long transaction it gives up loudly.
do $m1004b_sign_in_policy$
begin
  -- re-runnable: graphile-migrate applies current.sql again on every watch
  if to_regclass('platform.tenant_sign_in_policy') is not null then return; end if;

  set local lock_timeout = '5s';
  create table platform.tenant_sign_in_policy (
    tenant_id                 uuid not null default platform.current_tenant_id() references platform.tenant (id),
    required_methods          text[] not null default array['email_otp']::text[]
      constraint tenant_sign_in_policy_required_methods_check
      check (
        cardinality(required_methods) between 1 and 3
        and array_position(required_methods, null) is null
        and required_methods <@ array['email_otp', 'totp', 'passkey']::text[]
        and (required_methods = array['email_otp']::text[] or not ('email_otp' = any (required_methods)))
      ),
    updated_at                timestamptz not null default now(),
    updated_by_membership_id  uuid,
    primary key (tenant_id),
    foreign key (tenant_id, updated_by_membership_id) references iam.membership (tenant_id, id)
  );
  comment on table platform.tenant_sign_in_policy is
    'M10-04b/PADR-071 D5-D6: the methods a tenant-admin identity must have verified on its session (any one of them). A missing row reads as {email_otp}, the behaviour before M10-04b. Operator Memberships are gated by the platform whatever this says.';
  call platform.protect_tenant_table('platform.tenant_sign_in_policy');
  grant select, insert, update on platform.tenant_sign_in_policy to crm_app;
end
$m1004b_sign_in_policy$;

-- M10-04b: the schema this migration leaves behind, the next after 000060. Its own statement, outside the guarded block
-- above. SUPPORTED_SCHEMA {min: 61, latest: 61}: the sign-in gate reads the new table on every gated request, so this
-- build fails (42P01) on schema 60.
create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 61';
