begin;
create table uat_private.calendar_subscription (
  user_id uuid primary key references public.uat_members(user_id) on delete cascade,
  token_digest bytea not null unique check (octet_length(token_digest) = 32),
  created_at timestamptz not null
);

alter table uat_private.calendar_subscription enable row level security;
revoke all on uat_private.calendar_subscription from public, anon, authenticated, service_role;

create function uat_private.calendar_subscription_owner() returns uuid
language plpgsql stable set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
begin
  if viewer.deleted_at is not null or not exists (
    select 1 from auth.users account where account.id = viewer.user_id and account.deleted_at is null
  ) then
    raise exception 'no_membership' using errcode = '42501';
  end if;
  return viewer.user_id;
end;
$$;

create function public.uat_calendar_subscription_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  owner_id uuid := uat_private.calendar_subscription_owner();
  subscribed_at timestamptz;
begin
  select subscription.created_at into subscribed_at
  from uat_private.calendar_subscription subscription where subscription.user_id = owner_id;
  return jsonb_build_object('active', found, 'created_at', subscribed_at);
end;
$$;

create function public.uat_calendar_subscription_create(token_digest_hex text, replace_existing boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := uat_private.calendar_subscription_owner();
  subscribed_at timestamptz;
begin
  if token_digest_hex is null or token_digest_hex collate "C" !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_calendar_subscription_digest' using errcode = '22023';
  end if;

  insert into uat_private.calendar_subscription (user_id, token_digest, created_at)
  values (owner_id, decode(token_digest_hex, 'hex'), clock_timestamp())
  on conflict (user_id) do update
  set token_digest = excluded.token_digest, created_at = excluded.created_at
  where replace_existing
  returning created_at into subscribed_at;

  if not found then
    raise exception 'calendar_subscription_exists' using errcode = 'PT409';
  end if;
  return jsonb_build_object('active', true, 'created_at', subscribed_at);
end;
$$;

create function public.uat_calendar_subscription_delete() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := uat_private.calendar_subscription_owner();
begin
  delete from uat_private.calendar_subscription subscription where subscription.user_id = owner_id;
  return jsonb_build_object('active', false, 'created_at', null);
end;
$$;

create function public.uat_calendar_subscription_feed(subscription_secret text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  viewer public.uat_members;
begin
  if subscription_secret is null or subscription_secret collate "C" !~ '^[0-9a-f]{64}$' then
    return null;
  end if;

  select member.* into viewer
  from uat_private.calendar_subscription subscription
  join public.uat_members member on member.user_id = subscription.user_id
  join auth.users account on account.id = member.user_id
  where subscription.token_digest = sha256(convert_to(subscription_secret, 'UTF8'))
    and member.active and member.deleted_at is null and account.deleted_at is null;
  if not found then return null; end if;

  return jsonb_build_object(
    'modified_at', (select planner.updated_at from public.uat_planner planner where planner.id),
    'tasks', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', task.id, 'title', task.title, 'source', task.source,
        'due_date', to_char(task.due_at at time zone 'Asia/Bangkok', 'YYYY-MM-DD')
      ) order by task.id)
      from uat_private.planner_tasks(
        case when viewer.system_role <> 'admin' then viewer.planner_person_id end
      ) task
      where task.source in ('clip', 'work') and task.due_at is not null
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function uat_private.calendar_subscription_owner(), public.uat_calendar_subscription_status(),
  public.uat_calendar_subscription_create(text, boolean), public.uat_calendar_subscription_delete(),
  public.uat_calendar_subscription_feed(text) from public, anon, authenticated, service_role;
grant execute on function public.uat_calendar_subscription_status(),
  public.uat_calendar_subscription_create(text, boolean), public.uat_calendar_subscription_delete() to authenticated;
grant execute on function public.uat_calendar_subscription_feed(text) to anon;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (15,'650b4febfd0b9216397b69d25469025aceea3d827660d0c407f95272a4fcc4ce','supabase/migrations/20261130100014_production_line_014.sql','84991986f8c0842e57f3c6f871f4b575c025079deb1c48da3311f582841938f1');
commit;
