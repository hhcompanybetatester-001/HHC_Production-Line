begin;

create schema uat_private;
revoke all on schema uat_private from public;

create table public.uat_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null,
  department text not null,
  planner_role text not null default 'none' check (planner_role in ('none', 'admin', 'team')),
  planner_person_id text,
  cash_role text not null default 'none' check (cash_role in ('none', 'requester', 'reviewer', 'accounting')),
  active boolean not null default true,
  check (planner_role <> 'team' or planner_person_id is not null)
);

create table public.uat_planner (
  id boolean primary key default true check (id),
  version integer not null default 0,
  state jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

insert into public.uat_planner(state) values (
  '{"ch":[{"id":"yt","n":"YouTube Shorts","s":"YT","c":"#cc3434","on":1,"p":"YouTube"}],"t":[],"o":[],"w":[],"pp":[],"st":[{"n":"วางแผน","c":"#6b7280"},{"n":"กำลังดำเนินการ","c":"#b45309"},{"n":"ลงแล้ว","c":"#15803d","d":1,"adm":1},{"n":"เลื่อน","c":"#b91c1c"}],"cfg":{}}'
);

create table public.uat_planner_changes (
  version integer primary key,
  actor_id uuid not null,
  created_at timestamptz not null default now()
);

alter table public.uat_members enable row level security;
alter table public.uat_planner enable row level security;
alter table public.uat_planner_changes enable row level security;
revoke all on public.uat_members, public.uat_planner, public.uat_planner_changes from anon, authenticated;

create function uat_private.member() returns public.uat_members
language plpgsql stable set search_path = '' as $$
declare
  member public.uat_members;
begin
  select * into member from public.uat_members where user_id = auth.uid() and active;
  if not found then
    raise exception 'no_membership' using errcode = '42501';
  end if;
  return member;
end;
$$;

create function public.uat_profile() returns jsonb
language sql stable security definer set search_path = '' as $$
  select to_jsonb(uat_private.member()) - 'active'
$$;

create function public.uat_planner_read() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
begin
  if member.planner_role = 'none' then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  return (select jsonb_build_object('version', version, 'state', state)
    from public.uat_planner where id);
end;
$$;

create function uat_private.is_team_task(task jsonb, person_id text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(task->>'src' = 'team' and task->'a' = jsonb_build_array(person_id), false)
$$;

create function uat_private.check_team_plan(prior jsonb, incoming jsonb, person_id text) returns void
language plpgsql set search_path = '' as $$
declare
  edit record;
  template jsonb;
  editors jsonb;
  old_status text;
  new_status text;
  row_defaults constant jsonb := '{"skip":0,"v":null,"sc":null,"rd":"","ed":[],"edx":0,"ch":null,"et":"","ete":"","oeh":null,"vm":"","vp":null}';
begin
  if prior - 'o' - 'w' <> incoming - 'o' - 'w'
    or exists (
      select 1 from jsonb_array_elements(prior->'w') previous
      full join jsonb_array_elements(incoming->'w') proposed
        on previous->>'id' = proposed->>'id'
      where previous is distinct from proposed
        and ((previous is not null and not uat_private.is_team_task(previous, person_id))
          or (proposed is not null and not uat_private.is_team_task(proposed, person_id)))
    ) then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  for edit in
    select previous as was, proposed as next
    from jsonb_array_elements(prior->'o') previous
    full join jsonb_array_elements(incoming->'o') proposed
      on previous->>'tid' = proposed->>'tid' and previous->>'k' = proposed->>'k'
        and previous->>'n' = proposed->>'n'
    where previous is distinct from proposed
  loop
    select item into template from jsonb_array_elements(prior->'t') item
      where item->>'id' = coalesce(edit.was, edit.next)->>'tid';
    editors := case when edit.was->>'edx' = '1' then '[]'::jsonb
      when coalesce(edit.was->'ed', '[]'::jsonb) <> '[]'::jsonb then edit.was->'ed'
      else coalesce(template->'ded', '[]'::jsonb) end;
    old_status := coalesce(nullif(edit.was->>'st', ''), template->>'st');
    new_status := coalesce(nullif(edit.next->>'st', ''), template->>'st');
    if template is null or not (editors ? person_id) or edit.next is null
      or (edit.was is not null and edit.was - 'st' - 'note' <> edit.next - 'st' - 'note')
      or (edit.was is null and (
        edit.next->>'n' <> '1'
        or not (row_defaults @> (edit.next - 'st' - 'note' - 'tid' - 'k' - 'n'))
      ))
      or (old_status is distinct from new_status and exists (
        select 1 from jsonb_array_elements(prior->'st') status
        where status->>'adm' in ('1', 'true') and status->>'n' in (old_status, new_status)
      )) then
      raise exception 'planner_forbidden' using errcode = '42501';
    end if;
  end loop;
end;
$$;

create function public.uat_planner_save(expected_version integer, incoming jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
  current_plan public.uat_planner;
  item jsonb;
  collection text;
begin
  if member.planner_role = 'none' then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  if incoming is null or jsonb_typeof(incoming) <> 'object'
    or octet_length(incoming::text) > 1500000 or jsonb_typeof(incoming->'cfg') is distinct from 'object' then
    raise exception 'invalid_planner' using errcode = '22023';
  end if;
  foreach collection in array array['ch','t','o','w','pp','st'] loop
    if jsonb_typeof(incoming->collection) is distinct from 'array' then
      raise exception 'invalid_planner' using errcode = '22023';
    end if;
    for item in select value from jsonb_array_elements(incoming->collection) loop
      if jsonb_typeof(item) <> 'object'
        or (item ? 'c' and coalesce(item->>'c','') !~ '^#[a-fA-F0-9]{3}([a-fA-F0-9]{3})?$')
        or (collection in ('t','ch','w','pp') and coalesce(item->>'id','') !~ '^[a-zA-Z0-9_-]{1,100}$')
        or (collection = 'o' and (
          coalesce(item->>'tid','') !~ '^[a-zA-Z0-9_-]{1,100}$'
          or coalesce(item->>'k','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          or coalesce(item->>'n','') !~ '^[1-9][0-9]{0,3}$'
        )) then
        raise exception 'invalid_planner' using errcode = '22023';
      end if;
    end loop;
    if collection <> 'st' and exists (
      select 1 from jsonb_array_elements(incoming->collection) value
      group by (case when collection = 'o' then concat_ws('/', value->>'tid', value->>'k', value->>'n') else value->>'id' end)
      having count(*) > 1
    ) then
      raise exception 'invalid_planner' using errcode = '22023';
    end if;
  end loop;
  select * into current_plan from public.uat_planner where id for update;
  if current_plan.version is distinct from expected_version then
    raise exception 'planner_conflict' using errcode = 'PT409';
  end if;
  if member.planner_role = 'team' then
    perform uat_private.check_team_plan(current_plan.state, incoming, member.planner_person_id);
  end if;
  update public.uat_planner set state = incoming, version = version + 1,
    updated_at = now(), updated_by = member.user_id where id
    returning * into current_plan;
  insert into public.uat_planner_changes values (current_plan.version, member.user_id);
  return jsonb_build_object('version', current_plan.version);
end;
$$;

revoke all on function public.uat_profile(), public.uat_planner_read(), public.uat_planner_save(integer, jsonb) from public, anon, authenticated;
grant execute on function public.uat_profile(), public.uat_planner_read(), public.uat_planner_save(integer, jsonb) to authenticated;

update public.uat_planner set state = state || jsonb_build_object('pp', '[{"id":"team-uat","n":"ทีมงาน UAT","c":"#7c3aed"}]'::jsonb, 't', jsonb_build_array(jsonb_build_object('id','sample-clip','n','คลิปตัวอย่าง UAT','c','#7c3aed','st','วางแผน','chs',jsonb_build_array('yt'),'d','[]'::jsonb,'dt',jsonb_build_array((now() at time zone 'Asia/Bangkok')::date),'note','ข้อมูลสมมติ','from',(now() at time zone 'Asia/Bangkok')::date,'to','','f','w','md','[]'::jsonb,'done',0,'tags',jsonb_build_array('ทดสอบ'),'eh',2,'ded',jsonb_build_array('team-uat')))) where id;

commit;

