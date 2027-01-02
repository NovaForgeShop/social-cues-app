-- Social Cues Stripe account-deletion release path.
-- Apply this to the live Supabase database before or with the matching app deploy.
-- Bindings and checkout rows keep ON DELETE RESTRICT; this migration archives
-- those rows and deletes them through a service-role RPC so workspace deletion
-- can complete without dropping the billing audit trail.

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local idle_in_transaction_session_timeout = '60s';

select pg_catalog.pg_advisory_xact_lock(
  pg_catalog.hashtextextended('social-cues:stripe-account-deletion:v1:migration', 0)
);

create table if not exists public.stripe_billing_deletion_archives (
  id uuid not null default pg_catalog.gen_random_uuid(),
  original_workspace_id uuid not null,
  record_kind text not null,
  stripe_environment text not null,
  stripe_customer_id text,
  stripe_subscription_id text,
  stripe_session_id text,
  plan_id text,
  subscription_status text,
  checkout_lifecycle_status text,
  requested_plan_id text,
  archived_at timestamptz not null default pg_catalog.now(),
  constraint stripe_billing_deletion_archives_pkey primary key (id),
  constraint stripe_billing_deletion_archives_kind_check
    check (record_kind in ('binding', 'checkout')),
  constraint stripe_billing_deletion_archives_environment_check
    check (stripe_environment in ('test', 'live'))
);

alter table public.stripe_billing_deletion_archives owner to postgres;
comment on table public.stripe_billing_deletion_archives is
  'social-cues:stripe-account-deletion:v1 sanitized billing and checkout history retained after workspace deletion';

create index if not exists stripe_billing_deletion_archives_workspace_idx
  on public.stripe_billing_deletion_archives(original_workspace_id, archived_at desc);

alter table public.stripe_billing_deletion_archives enable row level security;
alter table public.stripe_billing_deletion_archives force row level security;

revoke all on table public.stripe_billing_deletion_archives from public, anon, authenticated, service_role;

do $policies$
begin
  if not exists (
    select 1 from pg_catalog.pg_policy
    where polrelid = 'public.stripe_billing_deletion_archives'::regclass
      and polname = 'stripe_billing_deletion_archives_deny_client_access'
  ) then
    create policy stripe_billing_deletion_archives_deny_client_access
      on public.stripe_billing_deletion_archives
      as restrictive
      for all
      to anon, authenticated
      using (false)
      with check (false);
  end if;
end;
$policies$;

create or replace function public.social_cues_release_workspace_stripe_billing(
  p_workspace_id uuid
)
returns table (
  archived_bindings integer,
  archived_checkouts integer,
  deleted_bindings integer,
  deleted_checkouts integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_database_role text;
  v_jwt_role text;
  v_archived_bindings integer := 0;
  v_archived_checkouts integer := 0;
  v_deleted_bindings integer := 0;
  v_deleted_checkouts integer := 0;
begin
  v_database_role := nullif(pg_catalog.current_setting('role', true), 'none');
  v_jwt_role := nullif(pg_catalog.current_setting('request.jwt.claim.role', true), '');
  if v_database_role is distinct from 'service_role'
    or (v_jwt_role is not null and v_jwt_role <> 'service_role') then
    raise exception using errcode = '42501', message = 'STRIPE_ACCOUNT_DELETION_SERVICE_ROLE_REQUIRED';
  end if;

  if p_workspace_id is null then
    raise exception using errcode = '22023', message = 'STRIPE_ACCOUNT_DELETION_WORKSPACE_REQUIRED';
  end if;

  if pg_catalog.to_regclass('public.stripe_billing_bindings') is null
    or pg_catalog.to_regclass('public.stripe_checkout_sessions') is null then
    raise exception using errcode = '42P01', message = 'STRIPE_ACCOUNT_DELETION_BILLING_TABLES_REQUIRED';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('social-cues:stripe-account-deletion:' || p_workspace_id::text, 0)
  );

  insert into public.stripe_billing_deletion_archives (
    original_workspace_id,
    record_kind,
    stripe_environment,
    stripe_customer_id,
    stripe_subscription_id,
    plan_id,
    subscription_status
  )
  select
    binding_row.workspace_id,
    'binding',
    binding_row.stripe_environment,
    binding_row.stripe_customer_id,
    binding_row.stripe_subscription_id,
    binding_row.plan_id,
    binding_row.subscription_status
  from public.stripe_billing_bindings binding_row
  where binding_row.workspace_id = p_workspace_id;
  get diagnostics v_archived_bindings = row_count;

  insert into public.stripe_billing_deletion_archives (
    original_workspace_id,
    record_kind,
    stripe_environment,
    stripe_session_id,
    checkout_lifecycle_status,
    requested_plan_id
  )
  select
    checkout_row.workspace_id,
    'checkout',
    checkout_row.stripe_environment,
    checkout_row.stripe_session_id,
    checkout_row.lifecycle_status,
    checkout_row.requested_plan_id
  from public.stripe_checkout_sessions checkout_row
  where checkout_row.workspace_id = p_workspace_id;
  get diagnostics v_archived_checkouts = row_count;

  delete from public.stripe_checkout_sessions checkout_row
  where checkout_row.workspace_id = p_workspace_id;
  get diagnostics v_deleted_checkouts = row_count;

  delete from public.stripe_billing_bindings binding_row
  where binding_row.workspace_id = p_workspace_id;
  get diagnostics v_deleted_bindings = row_count;

  return query select
    v_archived_bindings,
    v_archived_checkouts,
    v_deleted_bindings,
    v_deleted_checkouts;
end;
$function$;

alter function public.social_cues_release_workspace_stripe_billing(uuid) owner to postgres;
comment on function public.social_cues_release_workspace_stripe_billing(uuid) is
  'social-cues:stripe-account-deletion:v1 service-only archive and release of workspace Stripe billing rows';
revoke all on function public.social_cues_release_workspace_stripe_billing(uuid)
  from public, anon, authenticated;
grant execute on function public.social_cues_release_workspace_stripe_billing(uuid)
  to service_role;

commit;
