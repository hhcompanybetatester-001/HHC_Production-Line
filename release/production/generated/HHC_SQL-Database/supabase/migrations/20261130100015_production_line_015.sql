begin;
create function uat_private.validate_planner_work_fields() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists (
    select 1
    from jsonb_array_elements(uat_private.planner_array(new.state->'w')) as work(item)
    where jsonb_typeof(item->'h') not in ('null', 'number')
      or (nullif(item->>'s', '') is not null and uat_private.planner_iso_date(item->>'s') is null)
      or (nullif(item->>'e', '') is not null and uat_private.planner_iso_date(item->>'e') is null)
  ) then
    raise exception 'invalid_planner' using errcode = '22023';
  end if;
  return new;
end
$$;

revoke all on function uat_private.validate_planner_work_fields()
from public, anon, authenticated;

create trigger uat_validate_planner_work_fields
before insert or update of state on public.uat_planner
for each row execute function uat_private.validate_planner_work_fields();



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (16,'df988fdf0bb33fd61d37a8e22b366e051dd5ec6fa2a358d98ea4ed6f436d9f9a','supabase/migrations/20261130100015_production_line_015.sql','69c3935de041fef98e31db5389e5eacd3d9506434e2254477fccbe388d71b6de');
commit;
