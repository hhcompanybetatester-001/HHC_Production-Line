begin;
create or replace function uat_private.check_team_plan(prior jsonb, incoming jsonb, person_id text) returns void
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
    editors := uat_private.planner_array(edit.was->'ed');
    -- An explicit empty assignment clears the default editors. A populated
    -- daily list also takes precedence for records saved before the override flag.
    if coalesce(edit.was->>'edx', '0') not in ('1', 'true') and jsonb_array_length(editors) = 0 then
      editors := uat_private.planner_array(template->'ded');
    end if;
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



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (24,'670c5cab9546ee38d1a0bf998485ebf5e51350924a5971c190d756b452e022f9','supabase/migrations/20261130100023_production_line_023.sql','4315b46fda71bf8610ab0440b2d201eae8e85aaae5514657732681fa53940080');
commit;
