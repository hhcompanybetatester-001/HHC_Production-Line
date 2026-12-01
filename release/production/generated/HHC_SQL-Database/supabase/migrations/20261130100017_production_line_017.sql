begin;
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



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (18,'d9f06d2f41545ab46e8c4e0852783af544c29b9babe94f085159a287653f5096','supabase/migrations/20261130100017_production_line_017.sql','7c10b4e5e1e541e5970eb14975bdafe33648319ed62ce61b7237bee29fdb6033');
commit;
