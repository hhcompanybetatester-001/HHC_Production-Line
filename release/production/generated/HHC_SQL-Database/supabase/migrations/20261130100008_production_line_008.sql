begin;
create function public.uat_admin_bulk_planner_access(
  target_ids uuid[], access_action text, requested_tabs text[] default array[]::text[]
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor public.uat_members := uat_private.account_admin();
  target public.uat_members;
  target_id uuid;
  known_tabs constant text[] := array['l','c','s','d','w','e','ec','k','tm'];
  tab_action boolean := access_action in ('grant_tabs', 'revoke_tabs');
  result_tabs text[];
  account_changes jsonb;
begin
  if access_action is null or access_action not in ('grant_tabs', 'revoke_tabs', 'suspend', 'reactivate')
    or coalesce(cardinality(target_ids), 0) not between 1 and 100
    or array_ndims(target_ids) <> 1
    or cardinality(target_ids) <> (select count(distinct id) from unnest(target_ids) as ids(id)) then
    raise exception 'invalid_account' using errcode = '22023';
  end if;

  if tab_action and (
    coalesce(cardinality(requested_tabs), 0) not between 1 and 9 or array_ndims(requested_tabs) <> 1
    or not (requested_tabs <@ known_tabs)
    or cardinality(requested_tabs) <> (select count(distinct code) from unnest(requested_tabs) as tabs(code))
  ) or (not tab_action and coalesce(cardinality(requested_tabs), 0) <> 0) then
    raise exception 'invalid_planner_tabs' using errcode = '22023';
  end if;

  -- Hold the same lock as individual permission updates while deriving each account's tab list.
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
  foreach target_id in array target_ids loop
    select * into target from public.uat_members where user_id = target_id;
    if not found then
      raise exception 'account_not_found' using errcode = 'PT404';
    end if;
    if target.system_role = 'admin' or (not tab_action and target.user_id = actor.user_id) then
      raise exception 'account_protected' using errcode = '42501';
    end if;

    if tab_action then
      result_tabs := array(
        select code from unnest(known_tabs) with ordinality as tabs(code, position)
        where case when access_action = 'grant_tabs'
          then code = any(target.planner_tabs) or code = any(requested_tabs)
          else code = any(target.planner_tabs) and code <> all(requested_tabs)
        end order by position
      );
      account_changes := jsonb_build_object('planner_tabs', result_tabs);
    else
      account_changes := jsonb_build_object('status', case when access_action = 'suspend' then 'suspended' else 'active' end);
    end if;
    perform public.uat_admin_update_user(target_id, account_changes);
  end loop;
  return jsonb_build_object('updated_count', cardinality(target_ids));
end
$$;

revoke all on function public.uat_admin_bulk_planner_access(uuid[],text,text[]) from public, anon, authenticated;
grant execute on function public.uat_admin_bulk_planner_access(uuid[],text,text[]) to authenticated;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (9,'461ccbf0d3e1eb758c961e7936b4889b38e8504e8577e3c8a143a850e5084f4f','supabase/migrations/20261130100008_production_line_008.sql','15ff56235611a30c3441e9eddfb95ebc535d305cb7a8565b43ed8a48240785e4');
commit;
