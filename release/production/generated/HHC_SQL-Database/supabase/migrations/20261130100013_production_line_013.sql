begin;
create table uat_private.personal_task (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.uat_members(user_id) on delete cascade,
  title text not null check (char_length(title) between 1 and 180),
  description text not null check (char_length(description) <= 3000),
  created_at timestamptz not null default now()
);

create index personal_task_owner on uat_private.personal_task (owner_id);

-- The source task can change or disappear after the employee checks it off.
create table uat_private.completed_task (
  user_id uuid not null references public.uat_members(user_id) on delete cascade,
  task_id text not null,
  completed_at timestamptz not null,
  details jsonb not null,
  primary key (user_id, task_id)
);

alter table uat_private.personal_task enable row level security;
alter table uat_private.completed_task enable row level security;
revoke all on uat_private.personal_task, uat_private.completed_task from public, anon, authenticated, service_role;

create or replace function uat_private.tasks_for(viewer public.uat_members)
returns table (
  id text, source text, title text, description text, assigned_by_id uuid,
  assigned_at timestamptz, due_at timestamptz, done boolean
)
language sql stable set search_path = '' as $$
  select 'task:' || task.id, 'general', task.title, task.description, task.assigned_by_id,
         task.assigned_at, task.due_at, task.done
  from uat_private.general_task task
  where task.assignee_id = viewer.user_id
  union all
  select native.id, native.source, native.title, native.description, native.assigned_by_id,
         native.assigned_at, native.due_at, native.done
  from uat_private.planner_tasks(
    case when viewer.system_role <> 'admin' then viewer.planner_person_id end
  ) native
  union all
  select 'personal:' || task.id, 'personal', task.title, task.description, null,
         task.created_at, null, false
  from uat_private.personal_task task
  where task.owner_id = viewer.user_id
$$;

create function uat_private.task_details(viewer public.uat_members)
returns table (
  id text, source text, title text, description text, assigned_by text,
  assigned_at timestamptz, due_at timestamptz, done boolean, planned_on date,
  my_checked boolean, my_checked_at timestamptz
)
language sql stable set search_path = '' as $$
  select task.id, task.source, task.title, task.description, actor.full_name,
         task.assigned_at, task.due_at, task.done,
         case when task.due_at is null or plan.planned_on <= (task.due_at at time zone 'Asia/Bangkok')::date
              then plan.planned_on end,
         check_state.checked, check_state.checked_at
  from uat_private.tasks_for(viewer) task
  left join public.uat_members actor on actor.user_id = task.assigned_by_id
  left join uat_private.task_plan plan on plan.user_id = viewer.user_id and plan.task_id = task.id
  left join uat_private.task_check check_state on check_state.user_id = viewer.user_id and check_state.task_id = task.id
$$;

revoke all on function uat_private.task_details(public.uat_members) from public, anon, authenticated, service_role;

-- Use the check event's original title even if the current assignment has changed.
-- For prior assignments that no longer project, keep every field still recoverable.
with live_tasks as materialized (
  select owner.user_id, task.id, task.title, to_jsonb(task) as details
  from (select distinct user_id from uat_private.task_check where checked) checked_owner
  join public.uat_members owner on owner.user_id = checked_owner.user_id
  cross join lateral uat_private.task_details(owner) task
  join uat_private.task_check check_state
    on (check_state.user_id, check_state.task_id) = (owner.user_id, task.id) and check_state.checked
), latest_event as (
  select distinct on (event.user_id, event.task_id) event.user_id, event.task_id, event.source, event.task_title
  from uat_private.task_check_event event
  join uat_private.task_check check_state
    on (check_state.user_id, check_state.task_id, check_state.checked_at) = (event.user_id, event.task_id, event.occurred_at)
  where check_state.checked and event.action = 'checked'
  order by event.user_id, event.task_id, event.id desc
)
insert into uat_private.completed_task (user_id, task_id, completed_at, details)
select check_state.user_id, check_state.task_id, check_state.checked_at,
       coalesce(task.details, jsonb_build_object(
         'id', check_state.task_id, 'source', event.source, 'description', '',
         'assigned_by', null, 'assigned_at', null, 'due_at', null, 'done', false,
         'planned_on', plan.planned_on, 'my_checked', true, 'my_checked_at', check_state.checked_at
       )) || jsonb_build_object('title', coalesce(event.task_title, task.title))
from uat_private.task_check check_state
left join live_tasks task on (task.user_id, task.id) = (check_state.user_id, check_state.task_id)
left join uat_private.task_plan plan on (plan.user_id, plan.task_id) = (check_state.user_id, check_state.task_id)
left join latest_event event on (event.user_id, event.task_id) = (check_state.user_id, check_state.task_id)
where check_state.checked and (task.id is not null or event.task_id is not null);

create function public.uat_personal_task_create(task_title text, task_description text, scheduled_date date default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
  created_id text;
begin
  if coalesce(char_length(btrim(task_title)), 0) not between 1 and 180
    or char_length(coalesce(task_description, '')) > 3000
    or (scheduled_date is not null and not isfinite(scheduled_date)) then
    raise exception 'invalid_personal_task' using errcode = '22023';
  end if;

  insert into uat_private.personal_task (owner_id, title, description)
  values (viewer.user_id, btrim(task_title), coalesce(btrim(task_description), ''))
  returning 'personal:' || id into created_id;

  if scheduled_date is not null then
    insert into uat_private.task_plan (user_id, task_id, planned_on)
    values (viewer.user_id, created_id, scheduled_date);
  end if;
  return jsonb_build_object('id', created_id);
end
$$;

create or replace function public.uat_tasks() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
begin
  return jsonb_build_object(
    'today', (now() at time zone 'Asia/Bangkok')::date,
    'tasks', coalesce((
      select jsonb_agg(to_jsonb(task) order by task.due_at, task.id)
      from uat_private.task_details(viewer) task
    ), '[]'::jsonb)
  );
end
$$;

create function public.uat_tasks_active() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
begin
  return jsonb_build_object(
    'today', (now() at time zone 'Asia/Bangkok')::date,
    'tasks', coalesce((
      select jsonb_agg(to_jsonb(task) order by task.due_at, task.id)
      from uat_private.task_details(viewer) task
      where not coalesce(task.my_checked, task.done)
    ), '[]'::jsonb)
  );
end
$$;

create function public.uat_tasks_completed(requested_page integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
  page_size constant integer := 50;
  result jsonb;
begin
  with live_tasks as materialized (
    select * from uat_private.task_details(viewer)
  ), history as (
    select completed.task_id as id, completed.completed_at
    from uat_private.completed_task completed
    where completed.user_id = viewer.user_id
    union all
    select task.id, task.my_checked_at
    from live_tasks task
    where coalesce(task.my_checked, task.done) and not exists (
      select 1 from uat_private.completed_task completed
      where completed.user_id = viewer.user_id and completed.task_id = task.id
    )
  ), bounds as (
    select count(*) as total,
      greatest(1, least(coalesce(requested_page, 1), (count(*) + page_size - 1) / page_size)) as page
    from history
  ), page_tasks as (
    select history.id, history.completed_at
    from history
    order by history.completed_at desc nulls last, history.id
    limit page_size offset (select (bounds.page - 1) * page_size from bounds)
  )
  select jsonb_build_object(
    'page', bounds.page, 'page_size', page_size, 'total', bounds.total,
    'tasks', coalesce((
      select jsonb_agg(
        coalesce(snapshot.details, to_jsonb(task)) || jsonb_build_object(
          'completed_at', item.completed_at, 'can_reopen', task.id is not null
        ) order by item.completed_at desc nulls last, item.id
      )
      from page_tasks item
      left join live_tasks task on task.id = item.id
      left join uat_private.completed_task snapshot
        on snapshot.user_id = viewer.user_id and snapshot.task_id = item.id
    ), '[]'::jsonb)
  ) into result from bounds;
  return result;
end
$$;

create or replace function public.uat_task_check(target_task text, checked boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  viewer public.uat_members;
  assigned_task record;
  changed_at timestamptz;
begin
  if checked is null then
    raise exception 'invalid_task' using errcode = '22023';
  end if;

  viewer := uat_private.member();
  -- Hold the event stream lock through commit so the Sheet cursor cannot pass an uncommitted ID.
  perform pg_advisory_xact_lock(hashtextextended('uat_task_check_stream', 0));
  if target_task like 'work:%' or target_task like 'clip:%' then
    perform 1 from public.uat_planner where id for share;
  elsif target_task like 'task:%' then
    perform 1 from uat_private.general_task task
    where task.assignee_id = viewer.user_id and 'task:' || task.id = target_task for share;
  end if;

  select * into assigned_task from uat_private.task_details(viewer) task where task.id = target_task;
  if not found then
    raise exception 'task_not_found' using errcode = 'PT404';
  end if;
  if coalesce(assigned_task.my_checked, assigned_task.done) = checked then
    return jsonb_build_object('checked', checked, 'checked_at', assigned_task.my_checked_at);
  end if;

  changed_at := clock_timestamp();
  insert into uat_private.task_check (user_id, task_id, checked, checked_at)
  values (viewer.user_id, target_task, checked, changed_at)
  on conflict (user_id, task_id) do update
  set checked = excluded.checked, checked_at = excluded.checked_at;

  if checked then
    insert into uat_private.completed_task (user_id, task_id, completed_at, details)
    values (viewer.user_id, target_task, changed_at,
      to_jsonb(assigned_task) || jsonb_build_object('my_checked', true, 'my_checked_at', changed_at));
  else
    delete from uat_private.completed_task snapshot
    where snapshot.user_id = viewer.user_id and snapshot.task_id = target_task;
  end if;

  if assigned_task.source in ('general', 'work', 'clip') then
    insert into uat_private.task_check_event (
      occurred_at, user_id, username, full_name, task_title, action, source, task_id
    ) values (
      changed_at, viewer.user_id, viewer.username, viewer.full_name, assigned_task.title,
      case when checked then 'checked' else 'unchecked' end, assigned_task.source, target_task
    );
  end if;

  return jsonb_build_object('checked', checked, 'checked_at', changed_at);
end
$$;

create or replace function public.uat_task_sheet_feed(sync_token text, after_event bigint default 0) returns jsonb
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
        where id > coalesce(after_event, 0) and source in ('general', 'work', 'clip')
        order by id limit 250
      ) event
    ), '[]'::jsonb)
  );
end
$$;

revoke all on function public.uat_personal_task_create(text,text,date), public.uat_tasks_active(),
  public.uat_tasks_completed(integer) from public, anon, authenticated, service_role;
grant execute on function public.uat_personal_task_create(text,text,date), public.uat_tasks_active(),
  public.uat_tasks_completed(integer) to authenticated;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (14,'ddaa7d5ce3edf9806f00ecd74ff1a2bfc94bbe161eff601bffa6e4ba50b69a28','supabase/migrations/20261130100013_production_line_013.sql','3e4ff0a9416ac4f6983fac00d7d3cf0e7872189b1c6aa0c046c850546bb12fe0');
commit;
