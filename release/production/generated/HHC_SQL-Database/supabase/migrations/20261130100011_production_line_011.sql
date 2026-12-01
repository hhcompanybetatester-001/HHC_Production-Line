begin;
create table uat_private.task_check (
  user_id uuid not null references public.uat_members(user_id) on delete cascade,
  task_id text not null,
  checked boolean not null,
  checked_at timestamptz not null,
  primary key (user_id, task_id)
);

-- Keep the original account and task details even if either is renamed or removed.
create table uat_private.task_check_event (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null,
  user_id uuid not null,
  username text not null,
  full_name text not null,
  task_title text not null,
  action text not null check (action in ('checked', 'unchecked')),
  source text not null,
  task_id text not null
);

create table uat_private.task_sheet_config (
  singleton boolean primary key default true check (singleton),
  token_digest bytea not null check (octet_length(token_digest) = 32)
);

alter table uat_private.task_check enable row level security;
alter table uat_private.task_check_event enable row level security;
alter table uat_private.task_sheet_config enable row level security;

revoke all on uat_private.task_check, uat_private.task_check_event, uat_private.task_sheet_config
  from public, anon, authenticated, service_role;
revoke all on sequence uat_private.task_check_event_id_seq from public, anon, authenticated, service_role;

create or replace function public.uat_tasks() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
  items jsonb;
begin
  select jsonb_agg(
    (to_jsonb(task) - 'assigned_by_id') || jsonb_build_object(
      'assigned_by', actor.full_name,
      'planned_on', case when task.due_at is null or plan.planned_on <= (task.due_at at time zone 'Asia/Bangkok')::date
                         then plan.planned_on end,
      'my_checked', personal.checked,
      'my_checked_at', personal.checked_at
    ) order by task.due_at, task.id
  ) into items
  from uat_private.tasks_for(viewer) task
  left join public.uat_members actor on actor.user_id = task.assigned_by_id
  left join uat_private.task_plan plan on plan.user_id = viewer.user_id and plan.task_id = task.id
  left join uat_private.task_check personal on personal.user_id = viewer.user_id and personal.task_id = task.id;

  return jsonb_build_object('today', (now() at time zone 'Asia/Bangkok')::date,
                            'tasks', coalesce(items, '[]'::jsonb));
end
$$;

create function public.uat_task_check(target_task text, checked boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  viewer public.uat_members;
  assigned_task record;
  personal uat_private.task_check;
  changed_at timestamptz;
begin
  if checked is null then
    raise exception 'invalid_task' using errcode = '22023';
  end if;

  -- Only one check transaction can allocate an event ID at a time. Holding the
  -- lock through commit prevents a sync cursor from passing an uncommitted ID.
  perform pg_advisory_xact_lock(hashtextextended('uat_task_check_stream', 0));
  viewer := uat_private.member();
  select task.source, task.title, task.done into assigned_task
  from uat_private.tasks_for(viewer) task where task.id = target_task;
  if not found then
    raise exception 'task_not_found' using errcode = 'PT404';
  end if;

  select * into personal from uat_private.task_check current_check
  where current_check.user_id = viewer.user_id and current_check.task_id = target_task;
  if coalesce(personal.checked, assigned_task.done) = checked then
    return jsonb_build_object('checked', checked, 'checked_at', personal.checked_at);
  end if;

  changed_at := clock_timestamp();
  insert into uat_private.task_check (user_id, task_id, checked, checked_at)
  values (viewer.user_id, target_task, checked, changed_at)
  on conflict (user_id, task_id) do update
  set checked = excluded.checked, checked_at = excluded.checked_at;

  insert into uat_private.task_check_event (
    occurred_at, user_id, username, full_name, task_title, action, source, task_id
  ) values (
    changed_at, viewer.user_id, viewer.username, viewer.full_name, assigned_task.title,
    case when checked then 'checked' else 'unchecked' end, assigned_task.source, target_task
  );

  return jsonb_build_object('checked', checked, 'checked_at', changed_at);
end
$$;

create function public.uat_task_sheet_feed(sync_token text, after_event bigint default 0) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if nullif(sync_token, '') is null or not exists (
    select 1 from uat_private.task_sheet_config config
    where config.singleton and config.token_digest = sha256(convert_to(sync_token, 'UTF8'))
  ) then
    raise exception 'task_sheet_forbidden' using errcode = 'PT401';
  end if;

  return jsonb_build_object(
    'staff', coalesce((
      select jsonb_agg(jsonb_build_object('username', member.username, 'full_name', member.full_name)
        order by member.username)
      from public.uat_members member
      where member.active and member.deleted_at is null and member.system_role <> 'admin'
    ), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
        'seq', event.id::text,
        'occurred_at', event.occurred_at,
        'username', event.username,
        'full_name', event.full_name,
        'task_title', event.task_title,
        'checked', event.action = 'checked',
        'source', event.source,
        'task_id', event.task_id
      ) order by event.id)
      from (
        select * from uat_private.task_check_event
        where id > coalesce(after_event, 0)
        order by id limit 250
      ) event
    ), '[]'::jsonb)
  );
end
$$;

revoke all on function public.uat_task_check(text, boolean), public.uat_task_sheet_feed(text, bigint)
  from public, anon, authenticated, service_role;
grant execute on function public.uat_task_check(text, boolean) to authenticated;
grant execute on function public.uat_task_sheet_feed(text, bigint) to anon;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (12,'e99d786d7e10b3d92a2391e70e7741946e1d0f562e81760c242063a45f054266','supabase/migrations/20261130100011_production_line_011.sql','f7fc963c3cd48ab4d4c595d38806448871aa344eec48770a1761cf38357cd619');
commit;
