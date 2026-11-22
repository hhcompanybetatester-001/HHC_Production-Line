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

