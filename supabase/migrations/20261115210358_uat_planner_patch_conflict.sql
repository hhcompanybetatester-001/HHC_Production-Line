alter function public.uat_planner_patch(integer,text,jsonb) set schema uat_private;
revoke all on function uat_private.uat_planner_patch(integer,text,jsonb) from public, anon, authenticated;

-- A stale planner baseline needs a client reload. Return a terminal HTTP conflict.
create function public.uat_planner_patch(expected_version integer, active_tab text, changes jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  return uat_private.uat_planner_patch(expected_version, active_tab, changes);
exception when serialization_failure then
  raise exception 'planner_conflict' using errcode = 'PT409';
end
$$;

revoke all on function public.uat_planner_patch(integer,text,jsonb) from public, anon, authenticated;
grant execute on function public.uat_planner_patch(integer,text,jsonb) to authenticated;

