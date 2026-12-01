begin;
alter table public.uat_members
  add column username text not null default ('user-' || gen_random_uuid()::text),
  add column system_role text not null default 'user',
  add column can_assign_tasks boolean not null default false,
  add column deleted_at timestamptz;

with candidates as (
  select member.user_id, lower(coalesce(
    nullif(member.planner_person_id, ''),
    nullif(split_part(to_jsonb(auth_user)->>'email', '@', 1), '')
  )) as alias
  from public.uat_members member join auth.users auth_user on auth_user.id = member.user_id
), unambiguous as (
  select user_id, alias, count(*) over (partition by alias) as matches from candidates
)
update public.uat_members member
set username = unambiguous.alias
from unambiguous
where member.user_id = unambiguous.user_id
  and unambiguous.matches = 1
  and unambiguous.alias ~ '^[a-z0-9][a-z0-9._-]{2,49}$'
  and unambiguous.alias <> 'admin'
  and not exists (
    select 1 from public.uat_members existing where existing.username = unambiguous.alias
  );

-- An established UAT with one active planner administrator has a clear owner.
-- An empty install or ambiguous roster requires explicit provisioning.
with candidates as (
  select user_id, count(*) over () as matches
  from public.uat_members where active and planner_role = 'admin'
)
update public.uat_members member
set username = 'admin', system_role = 'admin'
from candidates where candidates.matches = 1 and candidates.user_id = member.user_id;

alter table public.uat_members
  add constraint uat_member_username_format check (username ~ '^[a-z0-9][a-z0-9._-]{2,49}$'),
  add constraint uat_member_username_unique unique (username),
  add constraint uat_member_system_role check (system_role in ('admin', 'co_admin', 'user')),
  add constraint uat_member_reserved_admin check (
    (username = 'admin') = (system_role = 'admin') and (system_role <> 'admin' or active)
  ),
  add constraint uat_member_deleted_inactive check (deleted_at is null or not active);

create function uat_private.account_admin() returns public.uat_members
language plpgsql stable set search_path = '' as $$
declare
  actor public.uat_members := uat_private.member();
begin
  if actor.system_role not in ('admin', 'co_admin') then
    raise exception 'account_forbidden' using errcode = '42501';
  end if;
  return actor;
end;
$$;

create function public.uat_admin_users() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform uat_private.account_admin();
  return coalesce((
    select jsonb_agg(
      to_jsonb(member) || jsonb_build_object('email', to_jsonb(account)->>'email')
      order by member.deleted_at nulls first, member.username
    )
    from public.uat_members member join auth.users account on account.id = member.user_id
  ), '[]'::jsonb);
end;
$$;

create function public.uat_admin_people() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform uat_private.account_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', person->>'id', 'name', person->>'n')
      order by person->>'n', person->>'id')
    from public.uat_planner planner
    cross join lateral jsonb_array_elements(planner.state->'pp') person
    where planner.id
  ), '[]'::jsonb);
end;
$$;

create function public.uat_admin_update_user(target_id uuid, changes jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor public.uat_members;
  target public.uat_members;
  revised public.uat_members;
  requested_status text;
begin
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
  actor := uat_private.account_admin();
  select * into target from public.uat_members where user_id = target_id;
  if not found then
    raise exception 'account_not_found' using errcode = 'PT404';
  end if;
  if target.system_role = 'admin' and actor.user_id <> target.user_id then
    raise exception 'account_protected' using errcode = '42501';
  end if;
  if target.deleted_at is not null then
    raise exception 'account_deleted' using errcode = '22023';
  end if;
  if changes is null or jsonb_typeof(changes) <> 'object' then
    raise exception 'invalid_account' using errcode = '22023';
  end if;
  if changes - array['username', 'full_name', 'department', 'system_role', 'planner_role',
                         'planner_person_id', 'can_assign_tasks', 'status'] <> '{}'::jsonb
      or exists (
        select 1 from jsonb_each(changes) field
        where (field.key = 'can_assign_tasks' and jsonb_typeof(field.value) <> 'boolean')
           or (field.key = 'planner_person_id' and jsonb_typeof(field.value) not in ('string', 'null'))
           or (field.key not in ('can_assign_tasks', 'planner_person_id') and jsonb_typeof(field.value) <> 'string')
      ) then
    raise exception 'invalid_account' using errcode = '22023';
  end if;

  revised := target;
  revised.username := lower(btrim(coalesce(changes->>'username', target.username)));
  revised.full_name := btrim(coalesce(changes->>'full_name', target.full_name));
  revised.department := btrim(coalesce(changes->>'department', target.department));
  revised.system_role := coalesce(changes->>'system_role', target.system_role);
  revised.planner_role := coalesce(changes->>'planner_role', target.planner_role);
  if changes ? 'planner_person_id' then
    revised.planner_person_id := nullif(btrim(changes->>'planner_person_id'), '');
  end if;
  if changes ? 'can_assign_tasks' then
    revised.can_assign_tasks := (changes->>'can_assign_tasks')::boolean;
  end if;
  requested_status := changes->>'status';
  if requested_status is not null then
    revised.active := requested_status = 'active';
    if requested_status = 'deleted' then
      revised.deleted_at := now();
    end if;
  end if;

  if revised.username !~ '^[a-z0-9][a-z0-9._-]{2,49}$'
      or char_length(revised.full_name) not between 1 and 120
      or char_length(revised.department) not between 1 and 120
      or revised.system_role not in ('admin', 'co_admin', 'user')
      or revised.planner_role not in ('none', 'team', 'admin')
      or (requested_status is not null and requested_status not in ('active', 'suspended', 'deleted'))
      or (revised.planner_role = 'team' and revised.planner_person_id is null) then
    raise exception 'invalid_account' using errcode = '22023';
  end if;
  if (target.system_role <> 'admin' and (revised.system_role = 'admin' or revised.username = 'admin'))
      or (target.system_role = 'admin' and (
        revised.username <> 'admin' or revised.system_role <> 'admin' or revised.planner_role <> 'admin'
      ))
      or (target.user_id = actor.user_id and (
        not revised.active or revised.system_role <> target.system_role
      )) then
    raise exception 'account_protected' using errcode = '42501';
  end if;
  if revised.planner_person_id is not null and revised.planner_person_id is distinct from target.planner_person_id
      and not exists (
        select 1 from public.uat_planner planner
        cross join lateral jsonb_array_elements(planner.state->'pp') person
        where planner.id and person->>'id' = revised.planner_person_id
      ) then
    raise exception 'account_invalid_person' using errcode = '22023';
  end if;
  if revised.active and revised.planner_person_id is not null
      and (not target.active or revised.planner_person_id is distinct from target.planner_person_id)
      and exists (
        select 1 from public.uat_members member
        where member.user_id <> target_id and member.active and member.planner_person_id = revised.planner_person_id
      ) then
    raise exception 'account_person_taken' using errcode = 'PT409';
  end if;

  update public.uat_members
  set username = revised.username, full_name = revised.full_name, department = revised.department,
      system_role = revised.system_role, planner_role = revised.planner_role,
      planner_person_id = revised.planner_person_id, can_assign_tasks = revised.can_assign_tasks,
      active = revised.active, deleted_at = revised.deleted_at
  where user_id = target_id returning * into revised;
  return to_jsonb(revised) || jsonb_build_object('email', (
    select to_jsonb(account)->>'email' from auth.users account where account.id = revised.user_id
  ));
exception when unique_violation then
  raise exception 'account_username_taken' using errcode = 'PT409';
end;
$$;

create function public.uat_account_creation_check(requested_username text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare
  actor public.uat_members := uat_private.account_admin();
begin
  if requested_username is null or requested_username !~ '^[a-z0-9][a-z0-9._-]{2,49}$'
      or requested_username = 'admin' then
    raise exception 'invalid_account' using errcode = '22023';
  end if;
  if exists (select 1 from public.uat_members where username = requested_username) then
    raise exception 'account_username_taken' using errcode = 'PT409';
  end if;
  return actor.user_id;
end;
$$;

create function public.uat_account_register(
  actor_id uuid, created_user_id uuid, requested_username text, requested_name text, requested_department text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member public.uat_members;
begin
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
  if not exists (
    select 1 from public.uat_members
    where user_id = actor_id and active and system_role in ('admin', 'co_admin')
  ) then
    raise exception 'account_forbidden' using errcode = '42501';
  end if;
  if requested_username is null or requested_username !~ '^[a-z0-9][a-z0-9._-]{2,49}$'
      or requested_username = 'admin'
      or char_length(coalesce(btrim(requested_name), '')) not between 1 and 120
      or char_length(coalesce(btrim(requested_department), '')) not between 1 and 120 then
    raise exception 'invalid_account' using errcode = '22023';
  end if;
  insert into public.uat_members(user_id, username, full_name, department)
  values (created_user_id, requested_username, btrim(requested_name), btrim(requested_department))
  returning * into member;
  return to_jsonb(member) || jsonb_build_object('email', (
    select to_jsonb(account)->>'email' from auth.users account where account.id = member.user_id
  ));
exception when unique_violation then
  raise exception 'account_username_taken' using errcode = 'PT409';
end;
$$;

create function public.uat_username_email(login_username text) returns text
language sql stable security definer set search_path = '' as $$
  select to_jsonb(account)->>'email'
  from public.uat_members member join auth.users account on account.id = member.user_id
  where member.active and member.username = lower(btrim(login_username))
$$;

revoke all on function uat_private.account_admin() from public, anon, authenticated;
revoke all on function public.uat_admin_users(), public.uat_admin_people(),
  public.uat_admin_update_user(uuid, jsonb), public.uat_account_creation_check(text),
  public.uat_account_register(uuid, uuid, text, text, text), public.uat_username_email(text)
from public, anon, authenticated, service_role;
grant execute on function public.uat_admin_users(), public.uat_admin_people(),
  public.uat_admin_update_user(uuid, jsonb), public.uat_account_creation_check(text) to authenticated;
grant execute on function public.uat_account_register(uuid, uuid, text, text, text),
  public.uat_username_email(text) to service_role;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (4,'b222ecff952888edd992ee6bd4858ba545d07a9c42344fe6dd1f795f7af1fc7e','supabase/migrations/20261130100003_production_line_003.sql','4dc38c8078f79d4d0e98fa02ab66f194bba5623fd6e14daa461d2301b426fd3f');
commit;
