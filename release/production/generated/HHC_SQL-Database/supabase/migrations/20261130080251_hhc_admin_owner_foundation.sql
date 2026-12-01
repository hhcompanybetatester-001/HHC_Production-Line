begin;

create schema if not exists hhc_admin;
revoke all on schema hhc_admin from public, anon, authenticated, service_role;

alter default privileges in schema hhc_admin revoke all on tables from public, anon, authenticated, service_role;
alter default privileges in schema hhc_admin revoke all on sequences from public, anon, authenticated, service_role;
alter default privileges in schema hhc_admin revoke execute on functions from public, anon, authenticated, service_role;

create table if not exists hhc_admin.owner_bootstrap (
  singleton boolean primary key default true check (singleton),
  expected_email text not null check (
    expected_email = lower(btrim(expected_email))
    and char_length(expected_email) between 3 and 320
  ),
  claimed_user_id uuid unique references auth.users(id) on delete restrict,
  claimed_at timestamptz,
  created_at timestamptz not null default statement_timestamp(),
  check ((claimed_user_id is null) = (claimed_at is null))
);

create table if not exists hhc_admin.admin_principals (
  subject_id uuid primary key references auth.users(id) on delete restrict,
  status text not null check (status in ('active', 'suspended')),
  source text not null check (source in ('owner_bootstrap', 'managed')),
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp()
);

create table if not exists hhc_admin.admin_actor_roles (
  subject_id uuid not null references hhc_admin.admin_principals(subject_id) on delete restrict,
  role text not null check (role in (
    'policy_admin',
    'requester',
    'department_approver',
    'app_owner',
    'security_approver',
    'auditor',
    'connector_service'
  )),
  scope text not null default '*' check (char_length(btrim(scope)) between 1 and 200),
  granted_at timestamptz not null default statement_timestamp(),
  primary key (subject_id, role, scope)
);

alter table hhc_admin.owner_bootstrap enable row level security;
alter table hhc_admin.owner_bootstrap force row level security;
alter table hhc_admin.admin_principals enable row level security;
alter table hhc_admin.admin_principals force row level security;
alter table hhc_admin.admin_actor_roles enable row level security;
alter table hhc_admin.admin_actor_roles force row level security;

revoke all on all tables in schema hhc_admin from public, anon, authenticated, service_role;
revoke all on all sequences in schema hhc_admin from public, anon, authenticated, service_role;

insert into hhc_admin.owner_bootstrap(singleton, expected_email)
values (true, 'hhc_admin@hamhang.co')
on conflict (singleton) do nothing;

do $$
begin
  if (select count(*) from hhc_admin.owner_bootstrap) <> 1
    or not exists (
      select 1
      from hhc_admin.owner_bootstrap
      where singleton
        and expected_email = 'hhc_admin@hamhang.co'
    ) then
    raise exception 'HHC Admin owner bootstrap configuration conflicts with this release'
      using errcode = '55000';
  end if;
end
$$;

create or replace function hhc_admin.reject_owner_bootstrap_mutation()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'HHC Admin owner bootstrap cannot be deleted'
      using errcode = '55000';
  end if;

  if new.expected_email is distinct from old.expected_email then
    raise exception 'HHC Admin owner email configuration is immutable'
      using errcode = '55000';
  end if;

  if old.claimed_user_id is not null and (
    new.claimed_user_id is distinct from old.claimed_user_id
    or new.claimed_at is distinct from old.claimed_at
  ) then
    raise exception 'HHC Admin owner subject binding is immutable'
      using errcode = '55000';
  end if;

  return new;
end
$$;

drop trigger if exists owner_bootstrap_immutable on hhc_admin.owner_bootstrap;
create trigger owner_bootstrap_immutable
before update or delete on hhc_admin.owner_bootstrap
for each row execute function hhc_admin.reject_owner_bootstrap_mutation();

create or replace function hhc_admin.actor_document(p_subject_id uuid)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'subject_id', p_subject_id,
    'active', exists (
      select 1
      from hhc_admin.admin_principals principal
      where principal.subject_id = p_subject_id
        and principal.status = 'active'
    ),
    'roles', case
      when exists (
        select 1
        from hhc_admin.admin_principals principal
        where principal.subject_id = p_subject_id
          and principal.status = 'active'
      ) then coalesce((
        select jsonb_agg(
          jsonb_build_object('role', actor_role.role, 'scope', actor_role.scope)
          order by actor_role.role, actor_role.scope
        )
        from hhc_admin.admin_actor_roles actor_role
        where actor_role.subject_id = p_subject_id
      ), '[]'::jsonb)
      else '[]'::jsonb
    end
  )
$$;

create or replace function hhc_admin.current_actor_private()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor_id uuid := (select auth.uid());
begin
  if actor_id is null then
    raise exception 'authenticated HHC Admin subject required'
      using errcode = '42501';
  end if;

  return hhc_admin.actor_document(actor_id);
end
$$;

create or replace function hhc_admin.claim_owner_private()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_id uuid := (select auth.uid());
  bootstrap hhc_admin.owner_bootstrap%rowtype;
  actor_email text;
  actor_email_confirmed_at timestamptz;
begin
  if actor_id is null then
    raise exception 'authenticated HHC Admin subject required'
      using errcode = '42501';
  end if;

  select * into bootstrap
  from hhc_admin.owner_bootstrap
  where singleton
  for update;

  if not found then
    raise exception 'HHC Admin owner bootstrap is unavailable'
      using errcode = '55000';
  end if;

  if bootstrap.claimed_user_id is not null then
    if bootstrap.claimed_user_id is distinct from actor_id then
      raise exception 'HHC Admin owner has already been claimed'
        using errcode = '42501';
    end if;

    if not exists (
      select 1
      from hhc_admin.admin_principals principal
      join hhc_admin.admin_actor_roles actor_role
        on actor_role.subject_id = principal.subject_id
      where principal.subject_id = actor_id
        and principal.status = 'active'
        and actor_role.role = 'policy_admin'
        and actor_role.scope = '*'
    ) then
      raise exception 'HHC Admin owner access has been suspended or revoked'
        using errcode = '42501';
    end if;

    return hhc_admin.actor_document(actor_id)
      || jsonb_build_object('newly_claimed', false);
  end if;

  select lower(btrim(auth_user.email)), auth_user.email_confirmed_at
  into actor_email, actor_email_confirmed_at
  from auth.users auth_user
  where auth_user.id = actor_id;

  if not found
    or actor_email_confirmed_at is null
    or actor_email is distinct from bootstrap.expected_email then
    raise exception 'verified HHC Admin owner email required'
      using errcode = '42501';
  end if;

  if exists (
    select 1
    from hhc_admin.admin_principals principal
    where principal.subject_id = actor_id
  ) then
    raise exception 'existing HHC Admin principal cannot use owner bootstrap'
      using errcode = '42501';
  end if;

  update hhc_admin.owner_bootstrap
  set claimed_user_id = actor_id,
      claimed_at = statement_timestamp()
  where singleton;

  insert into hhc_admin.admin_principals(subject_id, status, source)
  values (actor_id, 'active', 'owner_bootstrap');

  insert into hhc_admin.admin_actor_roles(subject_id, role, scope)
  values (actor_id, 'policy_admin', '*');

  return hhc_admin.actor_document(actor_id)
    || jsonb_build_object('newly_claimed', true);
end
$$;

create or replace function public.hhc_admin_current_actor()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select hhc_admin.current_actor_private()
$$;

create or replace function public.hhc_admin_claim_owner()
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select hhc_admin.claim_owner_private()
$$;

revoke all on all functions in schema hhc_admin from public, anon, authenticated, service_role;
revoke all on function public.hhc_admin_current_actor() from public, anon, authenticated, service_role;
revoke all on function public.hhc_admin_claim_owner() from public, anon, authenticated, service_role;
grant usage on schema hhc_admin to authenticated;
grant execute on function hhc_admin.current_actor_private() to authenticated;
grant execute on function hhc_admin.claim_owner_private() to authenticated;
grant execute on function public.hhc_admin_current_actor() to authenticated;
grant execute on function public.hhc_admin_claim_owner() to authenticated;

comment on schema hhc_admin is 'Private HHC Admin control-plane foundation; not an exposed business-data schema.';
comment on function public.hhc_admin_claim_owner() is 'Claims the configured first owner from a verified end-user JWT and binds its immutable auth.users subject.';
comment on function public.hhc_admin_current_actor() is 'Returns only the authenticated caller central Admin state and roles.';

commit;
