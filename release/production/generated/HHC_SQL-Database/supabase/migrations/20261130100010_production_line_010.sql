begin;
create table uat_private.team_group (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80)
);

create unique index uat_team_group_name_key on uat_private.team_group (lower(name));

create table uat_private.team_group_member (
  group_id uuid not null references uat_private.team_group(id) on delete cascade,
  user_id uuid not null references public.uat_members(user_id) on delete cascade,
  primary key (group_id, user_id)
);

create index uat_team_group_member_user_idx on uat_private.team_group_member (user_id);

revoke all on table uat_private.team_group, uat_private.team_group_member from public, anon, authenticated;

create function public.uat_admin_team_groups() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform uat_private.account_admin();
  return (
    select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'member_ids', array(
      select m.user_id
      from uat_private.team_group_member membership
      join public.uat_members m on m.user_id = membership.user_id
      where membership.group_id = g.id and m.deleted_at is null and m.system_role <> 'admin'
      order by m.user_id
    )) order by g.name, g.id), '[]'::jsonb)
    from uat_private.team_group g
  );
end
$$;

create function public.uat_admin_save_team_group(target_id uuid, group_name text, member_ids uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  clean_name text := btrim(group_name);
  saved_id uuid;
begin
  perform uat_private.account_admin();
  if coalesce(char_length(clean_name), 0) not between 1 and 80 then
    raise exception 'invalid_team_group' using errcode = '22023';
  end if;
  if member_ids is null or cardinality(member_ids) > 100
    or array_ndims(member_ids) > 1
    or cardinality(member_ids) <> (
      select count(*) from public.uat_members
      where user_id = any(member_ids) and deleted_at is null and system_role <> 'admin'
    ) then
    raise exception 'invalid_team_member' using errcode = '22023';
  end if;

  if target_id is null then
    insert into uat_private.team_group (name) values (clean_name) returning id into saved_id;
  else
    update uat_private.team_group set name = clean_name where id = target_id returning id into saved_id;
    if not found then raise exception 'team_group_not_found' using errcode = 'PT404'; end if;
    delete from uat_private.team_group_member where group_id = saved_id;
  end if;

  insert into uat_private.team_group_member (group_id, user_id)
    select saved_id, member_id from unnest(member_ids) as members(member_id);
  return jsonb_build_object('id', saved_id);
exception when unique_violation then
  raise exception 'team_group_name_taken' using errcode = 'PT409';
end
$$;

create function public.uat_admin_delete_team_group(target_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform uat_private.account_admin();
  delete from uat_private.team_group where id = target_id;
  if not found then raise exception 'team_group_not_found' using errcode = 'PT404'; end if;
  return jsonb_build_object('id', target_id);
end
$$;

create function uat_private.planner_team_groups() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'person_ids', array(
    select distinct m.planner_person_id
    from uat_private.team_group_member membership
    join public.uat_members m on m.user_id = membership.user_id
    where membership.group_id = g.id and m.active and m.deleted_at is null
      and m.system_role <> 'admin' and m.planner_person_id ~ '^[a-zA-Z0-9_-]{1,100}$'
    order by m.planner_person_id
  )) order by g.name, g.id), '[]'::jsonb)
  from uat_private.team_group g
$$;

revoke all on function uat_private.planner_team_groups() from public, anon, authenticated;

revoke all on function public.uat_admin_team_groups(), public.uat_admin_save_team_group(uuid,text,uuid[]),
  public.uat_admin_delete_team_group(uuid) from public, anon, authenticated;
grant execute on function public.uat_admin_team_groups(), public.uat_admin_save_team_group(uuid,text,uuid[]),
  public.uat_admin_delete_team_group(uuid) to authenticated;

create or replace function uat_private.planner_directory(snapshot jsonb) returns jsonb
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
      filter (where assignable), '[]'::jsonb),
    'groups', uat_private.planner_team_groups()
  )
  from people
$$;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (11,'728958683a271c22c268bc6b0e74523c61781ce84b2c1f927f68c9dfeb50b29a','supabase/migrations/20261130100010_production_line_010.sql','5b87266b02605b51cd463239de92212fb51a00befdc6fe2af86c1ca54e9463c4');
commit;
