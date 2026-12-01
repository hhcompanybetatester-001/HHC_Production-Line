begin;
create table uat_private.general_task (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 180),
  description text not null check (char_length(description) <= 3000),
  assignee_id uuid not null references public.uat_members(user_id),
  assigned_by_id uuid not null references public.uat_members(user_id),
  assigned_at timestamptz not null default now(),
  due_at timestamptz not null check (isfinite(due_at)),
  done boolean not null default false
);

create index general_task_assignee on uat_private.general_task (assignee_id, due_at);

create table uat_private.task_plan (
  user_id uuid not null references public.uat_members(user_id),
  task_id text not null,
  planned_on date not null check (isfinite(planned_on)),
  primary key (user_id, task_id)
);

revoke all on uat_private.general_task, uat_private.task_plan from public, anon, authenticated;

create function uat_private.tasks_for(viewer public.uat_members)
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
    case when viewer.planner_role <> 'none' then viewer.planner_person_id end
  ) native
$$;

revoke all on function uat_private.tasks_for(public.uat_members) from public, anon, authenticated;

create function public.uat_tasks() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
  items jsonb;
begin
  select jsonb_agg(
    (to_jsonb(task) - 'assigned_by_id') || jsonb_build_object(
      'assigned_by', actor.full_name,
      'planned_on', case when task.due_at is null or plan.planned_on <= (task.due_at at time zone 'Asia/Bangkok')::date
                         then plan.planned_on end
    ) order by task.due_at, task.id
  ) into items
  from uat_private.tasks_for(viewer) task
  left join public.uat_members actor on actor.user_id = task.assigned_by_id
  left join uat_private.task_plan plan on plan.user_id = viewer.user_id and plan.task_id = task.id;

  return jsonb_build_object('today', (now() at time zone 'Asia/Bangkok')::date,
                            'tasks', coalesce(items, '[]'::jsonb));
end
$$;

create function public.uat_task_assignees() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  actor public.uat_members := uat_private.member();
begin
  if actor.system_role = 'user' and not actor.can_assign_tasks then
    raise exception 'task_assignment_forbidden' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', member.user_id, 'username', member.username, 'full_name', member.full_name
    ) order by member.full_name, member.username), '[]'::jsonb)
    from public.uat_members member where member.active and member.deleted_at is null
  );
end
$$;

create function public.uat_task_create(
  task_title text, task_description text, target_id uuid, deadline timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor public.uat_members := uat_private.member();
  created_id uuid;
begin
  if actor.system_role = 'user' and not actor.can_assign_tasks then
    raise exception 'task_assignment_forbidden' using errcode = '42501';
  end if;
  if coalesce(char_length(btrim(task_title)), 0) not between 1 and 180
    or char_length(coalesce(task_description, '')) > 3000
    or deadline is null or not isfinite(deadline) then
    raise exception 'invalid_task' using errcode = '22023';
  end if;

  perform 1 from public.uat_members member
    where member.user_id = target_id and member.active and member.deleted_at is null for share;
  if not found then
    raise exception 'invalid_task_assignee' using errcode = '22023';
  end if;

  insert into uat_private.general_task (title, description, assignee_id, assigned_by_id, due_at)
  values (btrim(task_title), coalesce(btrim(task_description), ''), target_id, actor.user_id, deadline)
  returning id into created_id;
  return jsonb_build_object('id', 'task:' || created_id);
end
$$;

create function public.uat_task_plan(target_task text, scheduled_date date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
  deadline timestamptz;
begin
  if target_task like 'work:%' or target_task like 'clip:%' then
    perform 1 from public.uat_planner where id for share;
  end if;
  select task.due_at into deadline from uat_private.tasks_for(viewer) task where task.id = target_task;
  if not found then
    raise exception 'task_not_found' using errcode = 'PT404';
  end if;
  if scheduled_date is not null and (
    not isfinite(scheduled_date) or scheduled_date > (deadline at time zone 'Asia/Bangkok')::date
  ) then
    raise exception 'task_plan_after_due' using errcode = '22023';
  end if;

  if scheduled_date is null then
    delete from uat_private.task_plan where user_id = viewer.user_id and task_id = target_task;
  else
    insert into uat_private.task_plan (user_id, task_id, planned_on)
    values (viewer.user_id, target_task, scheduled_date)
    on conflict (user_id, task_id) do update set planned_on = excluded.planned_on;
  end if;
  return jsonb_build_object('planned_on', scheduled_date);
end
$$;

create function public.uat_task_complete(target_task text, completed boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  viewer public.uat_members := uat_private.member();
  task_uuid uuid;
begin
  if target_task is null or target_task !~ '^task:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    raise exception 'task_not_found' using errcode = 'PT404';
  end if;
  if completed is null then
    raise exception 'invalid_task' using errcode = '22023';
  end if;
  task_uuid := substr(target_task, 6)::uuid;
  update uat_private.general_task set done = completed
    where id = task_uuid and assignee_id = viewer.user_id;
  if not found then
    raise exception 'task_not_found' using errcode = 'PT404';
  end if;
  return jsonb_build_object('done', completed);
end
$$;

revoke all on function public.uat_tasks(), public.uat_task_assignees(),
  public.uat_task_create(text,text,uuid,timestamptz), public.uat_task_plan(text,date),
  public.uat_task_complete(text,boolean) from public, anon, authenticated;
grant execute on function public.uat_tasks(), public.uat_task_assignees(),
  public.uat_task_create(text,text,uuid,timestamptz), public.uat_task_plan(text,date),
  public.uat_task_complete(text,boolean) to authenticated;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (6,'02263f32e952bb62c21151303d9307ae5e67c646b71d8948a58eed02593555b6','supabase/migrations/20261130100005_production_line_005.sql','32b7a3c9468ed0c8f0827b2aa300d251f27a73a2f89db087dccefa906dbef32f');
commit;
