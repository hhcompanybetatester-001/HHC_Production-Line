begin;
alter table public.uat_members
  add column planner_tabs text[] not null default array['l','c','s','d','w','e','ec','k','tm'],
  add constraint uat_member_valid_planner_tabs check (
    cardinality(planner_tabs) <= 9 and array_position(planner_tabs, null) is null
    and planner_tabs <@ array['l','c','s','d','w','e','ec','k','tm']
  ),
  add constraint uat_primary_admin_planner_tabs check (
    system_role <> 'admin' or planner_tabs @> array['l','c','s','d','w','e','ec','k','tm']
  );

alter function public.uat_admin_update_user(uuid, jsonb) set schema uat_private;
revoke all on function uat_private.uat_admin_update_user(uuid, jsonb) from public, anon, authenticated;

create function public.uat_admin_update_user(target_id uuid, changes jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  updated jsonb;
  tabs text[];
begin
  if not coalesce(changes ? 'planner_tabs', false) then
    return uat_private.uat_admin_update_user(target_id, changes);
  end if;

  perform uat_private.account_admin();
  if jsonb_typeof(changes) is distinct from 'object'
    or jsonb_typeof(changes->'planner_tabs') is distinct from 'array' then
    raise exception 'invalid_planner_tabs' using errcode = '22023';
  end if;

  select coalesce(array_agg(value order by position), array[]::text[])
    into tabs
  from jsonb_array_elements_text(changes->'planner_tabs') with ordinality as selected(value, position);

  if array_position(tabs, null) is not null
    or not (tabs <@ array['l','c','s','d','w','e','ec','k','tm'])
    or cardinality(tabs) <> (select count(distinct code) from unnest(tabs) as items(code)) then
    raise exception 'invalid_planner_tabs' using errcode = '22023';
  end if;

  -- Reuse the existing account lock, actor checks and per-account protection.
  updated := uat_private.uat_admin_update_user(target_id, changes - 'planner_tabs');
  if updated->>'system_role' = 'admin' then
    raise exception 'account_protected' using errcode = '42501';
  end if;

  update public.uat_members set planner_tabs = tabs where user_id = target_id;
  return jsonb_set(updated, '{planner_tabs}', to_jsonb(tabs));
end
$$;

create function uat_private.require_planner_tab(requested_tab text default null)
returns public.uat_members
language plpgsql stable set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
begin
  if member.planner_role = 'none' or cardinality(member.planner_tabs) = 0 then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  if requested_tab is not null and not (requested_tab = any(member.planner_tabs)) then
    raise exception 'planner_tab_forbidden' using errcode = '42501';
  end if;
  return member;
end
$$;

create function public.uat_planner_open_tab(active_tab text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members;
begin
  if active_tab is null then raise exception 'invalid_planner_tabs' using errcode = '22023'; end if;
  member := uat_private.require_planner_tab(active_tab);
  return jsonb_build_object('planner_tabs', member.planner_tabs);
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
      'can_restore', member.planner_role = 'admin'
        and exists (select 1 from uat_private.deleted_clip)
    )
    from public.uat_planner where id
  );
end
$$;

create function public.uat_planner_read_tab(active_tab text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.uat_planner_open_tab(active_tab);
  return public.uat_planner_read();
end
$$;

alter function public.uat_planner_save(integer, jsonb) set schema uat_private;
revoke all on function uat_private.uat_planner_save(integer, jsonb) from public, anon, authenticated;

create function public.uat_planner_save(expected_version integer, incoming jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform uat_private.require_planner_tab();
  return uat_private.uat_planner_save(expected_version, incoming);
end
$$;

create or replace function public.uat_planner_save_with_recovery(expected_version integer, incoming jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.uat_planner_save(expected_version, incoming);
  return public.uat_planner_read() - 'state';
end
$$;

create function public.uat_planner_save_tab(expected_version integer, incoming jsonb, active_tab text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if active_tab is null then raise exception 'invalid_planner_tabs' using errcode = '22023'; end if;
  perform uat_private.require_planner_tab(active_tab);
  return public.uat_planner_save_with_recovery(expected_version, incoming);
end
$$;

alter function public.uat_planner_restore_clip(integer) set schema uat_private;
revoke all on function uat_private.uat_planner_restore_clip(integer) from public, anon, authenticated;

create function public.uat_planner_restore_clip(expected_version integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform uat_private.require_planner_tab();
  return uat_private.uat_planner_restore_clip(expected_version);
end
$$;

revoke all on function uat_private.require_planner_tab(text) from public, anon, authenticated;
revoke all on function public.uat_admin_update_user(uuid,jsonb), public.uat_planner_open_tab(text),
  public.uat_planner_read_tab(text),
  public.uat_planner_save(integer,jsonb), public.uat_planner_save_tab(integer,jsonb,text),
  public.uat_planner_restore_clip(integer) from public, anon, authenticated;
grant execute on function public.uat_admin_update_user(uuid,jsonb), public.uat_planner_open_tab(text),
  public.uat_planner_read_tab(text),
  public.uat_planner_save(integer,jsonb), public.uat_planner_save_tab(integer,jsonb,text),
  public.uat_planner_restore_clip(integer) to authenticated;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (7,'e15e860438c02d4ef18f205cb6d022ccff6bd4d45619fb4c1a1a9986452d5474','supabase/migrations/20261130100006_production_line_006.sql','5040c52f7a5c07e95ae5bac720e0e077c26a62c8df277164cc6afb0219ea9b3e');
commit;
