begin;
create function uat_private.ensure_planner_person() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.system_role <> 'admin' and nullif(btrim(new.planner_person_id), '') is null then
    new.planner_person_id := 'acct-' || new.user_id;
  end if;
  return new;
end
$$;

revoke all on function uat_private.ensure_planner_person() from public, anon, authenticated;

create trigger uat_member_planner_identity
before insert or update of planner_person_id, system_role on public.uat_members
for each row execute function uat_private.ensure_planner_person();

update public.uat_members
set planner_person_id = 'acct-' || user_id
where system_role <> 'admin' and nullif(btrim(planner_person_id), '') is null;

create function uat_private.planner_directory(snapshot jsonb) returns jsonb
language sql stable set search_path = '' as $$
  with members as (
    select distinct on (m.planner_person_id)
      m.planner_person_id as id, m.full_name, m.username,
      m.active and m.deleted_at is null as assignable
    from public.uat_members m
    where m.system_role <> 'admin' and m.planner_person_id ~ '^[a-zA-Z0-9_-]{1,100}$'
    order by m.planner_person_id, (m.active and m.deleted_at is null) desc, m.username
  ),
  legacy as (
    select item->>'id' as id, item->>'n' as name, item->>'c' as color, position
    from jsonb_array_elements(
      case when jsonb_typeof(snapshot->'pp') = 'array' then snapshot->'pp' else '[]'::jsonb end
    ) with ordinality as old_people(item, position)
    where item->>'id' ~ '^[a-zA-Z0-9_-]{1,100}$'
  ),
  people as (
    select old.id, coalesce(nullif(old.name, ''), m.full_name, old.id) as name,
      old.color, 0 as source, old.position, coalesce(m.assignable, false) as assignable
    from legacy old left join members m using (id)
    union all
    select m.id, m.full_name, null, 1, row_number() over (order by m.username), m.assignable
    from members m where not exists (select 1 from legacy old where old.id = m.id)
  )
  select jsonb_build_object(
    'people', coalesce(jsonb_agg(jsonb_build_object('id', id, 'n', name, 'c',
      case when color ~ '^#[a-fA-F0-9]{3}([a-fA-F0-9]{3})?$' then color
      else (array['#6c5ce7','#007a68','#b24527','#b51a67','#165295','#73660c','#394c75'])
        [1 + get_byte(decode(md5(id), 'hex'), 0) % 7] end
    ) order by source, position), '[]'::jsonb),
    'assignable_ids', coalesce(jsonb_agg(id order by source, position)
      filter (where assignable), '[]'::jsonb)
  )
  from people
$$;

revoke all on function uat_private.planner_directory(jsonb) from public, anon, authenticated;

create or replace function public.uat_planner_open_tab(active_tab text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members;
begin
  if active_tab is null then raise exception 'invalid_planner_tabs' using errcode = '22023'; end if;
  member := uat_private.require_planner_tab(active_tab);
  return (
    select jsonb_build_object('planner_tabs', member.planner_tabs,
      'directory', uat_private.planner_directory(state))
    from public.uat_planner where id
  );
end
$$;

create or replace function public.uat_planner_read() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.require_planner_tab();
begin
  return (
    select jsonb_build_object(
      'version', version, 'state', state, 'planner_tabs', member.planner_tabs,
      'directory', uat_private.planner_directory(state),
      'can_restore', member.planner_role = 'admin'
        and exists (select 1 from uat_private.deleted_clip)
    )
    from public.uat_planner where id
  );
end
$$;

create or replace function public.uat_admin_people() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform uat_private.account_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', person->>'id', 'name', person->>'n')
      order by person->>'n', person->>'id')
    from public.uat_planner planner
    cross join lateral jsonb_array_elements(uat_private.planner_directory(planner.state)->'people') person
    where planner.id
  ), '[]'::jsonb);
end
$$;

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
$$;

create or replace function public.uat_task_assignees() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  actor public.uat_members := uat_private.member();
begin
  if actor.system_role = 'user' and not actor.can_assign_tasks then
    raise exception 'task_assignment_forbidden' using errcode = '42501';
  end if;
  return (
    with names as (
      select person->>'id' as id, person->>'n' as name
      from public.uat_planner planner
      cross join lateral jsonb_array_elements(uat_private.planner_directory(planner.state)->'people') person
      where planner.id
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', member.user_id, 'username', member.username, 'full_name', coalesce(names.name, member.full_name)
    ) order by coalesce(names.name, member.full_name), member.username), '[]'::jsonb)
    from public.uat_members member
    left join names on names.id = member.planner_person_id
    where member.active and member.deleted_at is null and member.system_role <> 'admin'
  );
end
$$;

create or replace function public.uat_task_create(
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
    where member.user_id = target_id and member.active and member.deleted_at is null
      and member.system_role <> 'admin' for share;
  if not found then
    raise exception 'invalid_task_assignee' using errcode = '22023';
  end if;

  insert into uat_private.general_task (title, description, assignee_id, assigned_by_id, due_at)
  values (btrim(task_title), coalesce(btrim(task_description), ''), target_id, actor.user_id, deadline)
  returning id into created_id;
  return jsonb_build_object('id', 'task:' || created_id);
end
$$;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (8,'9e3edc8475740a1d3ee67f5c26b81975305221a7abffae6e3fc392a0eef9c868','supabase/migrations/20261130100007_production_line_007.sql','5285e93fb68c300fef1d4258f4a412ceb2e152992e9f94eac44747dbf799840a');
commit;
