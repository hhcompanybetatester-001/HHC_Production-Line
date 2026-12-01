begin;
create table uat_private.deleted_clip (
  singleton boolean primary key default true check (singleton),
  clip jsonb not null,
  position integer not null,
  daily jsonb not null
);

revoke all on uat_private.deleted_clip from public, anon, authenticated;

create function uat_private.remember_deleted_clip() returns trigger
language plpgsql set search_path = '' as $$
declare
  matches integer;
  removed jsonb;
  original_position integer;
  daily_rows jsonb;
begin
  select count(*), (jsonb_agg(entry.clip)->0), min(entry.ordinality)::integer - 1
    into matches, removed, original_position
  from jsonb_array_elements(old.state->'t') with ordinality as entry(clip, ordinality)
  where not exists (
    select 1 from jsonb_array_elements(new.state->'t') as remaining(clip)
    where remaining.clip->>'id' = entry.clip->>'id'
  );

  -- The UI deletes one clip type at a time. A bulk replacement does not
  -- discard the previous recovery record or pick an arbitrary type.
  if matches = 1 then
    select coalesce(jsonb_agg(entry.row order by entry.ordinality), '[]'::jsonb)
      into daily_rows
    from jsonb_array_elements(old.state->'o') with ordinality as entry(row, ordinality)
    where entry.row->>'tid' = removed->>'id';

    insert into uat_private.deleted_clip(clip, position, daily)
      values (removed, original_position, daily_rows)
    on conflict (singleton) do update
      set clip = excluded.clip, position = excluded.position, daily = excluded.daily;
  end if;
  return new;
end;
$$;

revoke all on function uat_private.remember_deleted_clip() from public, anon, authenticated;
create trigger remember_deleted_clip
  after update of state on public.uat_planner
  for each row when (
    new.updated_by is not null and new.version = old.version + 1
    and (old.state->'t') is distinct from (new.state->'t')
  )
  execute function uat_private.remember_deleted_clip();

create or replace function public.uat_planner_read() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
begin
  if member.planner_role = 'none' then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  return (
    select jsonb_build_object(
      'version', version, 'state', state,
      'can_restore', member.planner_role = 'admin'
        and exists (select 1 from uat_private.deleted_clip)
    )
    from public.uat_planner where id
  );
end;
$$;

create function public.uat_planner_save_with_recovery(expected_version integer, incoming jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.uat_planner_save(expected_version, incoming);
  return public.uat_planner_read() - 'state';
end;
$$;

create function public.uat_planner_restore_clip(expected_version integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
  current_plan public.uat_planner;
  archived uat_private.deleted_clip;
  missing_rows jsonb;
  restored jsonb;
begin
  if member.planner_role <> 'admin' then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;

  select * into current_plan from public.uat_planner where id for update;
  if current_plan.version is distinct from expected_version then
    raise exception 'planner_conflict' using errcode = 'PT409';
  end if;

  select * into archived from uat_private.deleted_clip where singleton;
  if not found then
    raise exception 'no_deleted_clip' using errcode = 'PT404';
  end if;
  if exists (
    select 1 from jsonb_array_elements(current_plan.state->'t') as existing(clip)
    where existing.clip->>'id' = archived.clip->>'id'
  ) then
    raise exception 'clip_already_present' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(saved.row order by saved.ordinality), '[]'::jsonb)
    into missing_rows
  from jsonb_array_elements(archived.daily) with ordinality as saved(row, ordinality)
  where not exists (
    select 1 from jsonb_array_elements(current_plan.state->'o') as existing(row)
    where (existing.row->>'tid', existing.row->>'k', existing.row->>'n') =
          (saved.row->>'tid', saved.row->>'k', saved.row->>'n')
  );

  restored := jsonb_insert(current_plan.state, array['t', archived.position::text], archived.clip);
  restored := jsonb_set(restored, '{o}', (restored->'o') || missing_rows);
  perform public.uat_planner_save(expected_version, restored);
  delete from uat_private.deleted_clip where singleton;
  return public.uat_planner_read();
end;
$$;

revoke all on function public.uat_planner_save_with_recovery(integer, jsonb),
  public.uat_planner_restore_clip(integer) from public, anon, authenticated;
grant execute on function public.uat_planner_save_with_recovery(integer, jsonb),
  public.uat_planner_restore_clip(integer) to authenticated;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (3,'7a7ea22323b4f314a1a67d8db8918e22af667517c69414225ffebcc12da045a0','supabase/migrations/20261130100002_production_line_002.sql','a5e270455d03088dcc033e4068364dd5aa630be6281255e0c8866af60f610e4e');
commit;
