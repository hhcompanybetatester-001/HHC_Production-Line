begin;
-- Group JSON access before combining templates or removing a configuration key.
CREATE OR REPLACE FUNCTION uat_private.uat_planner_patch(expected_version integer, active_tab text, changes jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  member public.uat_members := uat_private.require_planner_tab(active_tab);
  prior public.uat_planner;
  incoming jsonb;
  permitted text[];
  collection text;
  removed_clips jsonb;
  removed_channels jsonb;
  status_change jsonb;
  saved jsonb;
begin
  permitted := case
    when active_tab = 'w' then array['w']
    when active_tab = 'd' then array['t']
    when active_tab = 'tm' then array['o','w']
    when active_tab in ('l','c') then array['t','o','ch','st','pp','status_changes']
    when active_tab in ('e','ec') then array['t','o','ch','st','pp','cfg','status_changes']
    else array[]::text[] end;
  if jsonb_typeof(changes) is distinct from 'object' or changes = '{}'::jsonb then
    raise exception 'invalid_planner' using errcode = '22023';
  end if;
  if changes - permitted <> '{}'::jsonb
    or (member.planner_role <> 'admin' and changes ?| array['t','ch','st','pp','cfg','status_changes']) then
    raise exception 'planner_tab_forbidden' using errcode = '42501';
  end if;
  select * into prior from public.uat_planner where id for update;
  if prior.version is distinct from expected_version then
    raise exception 'planner_conflict' using errcode = '40001';
  end if;
  incoming := prior.state;
  foreach collection in array array['ch','t','o','w','pp','st','cfg'] loop
    continue when not (changes ? collection);
    if collection = 'st' then
      incoming := jsonb_set(incoming, '{st}', changes->'st');
    elsif collection = 'cfg' then
      if jsonb_typeof(changes->'cfg') is distinct from 'object' or (changes->'cfg') - 'wd' <> '{}'::jsonb then
        raise exception 'invalid_planner' using errcode = '22023';
      end if;
      incoming := jsonb_set(incoming, '{cfg}', (incoming->'cfg') || (changes->'cfg'));
    else
      incoming := jsonb_set(incoming, array[collection], uat_private.apply_planner_rows(
        prior.state->collection, collection, changes->collection));
    end if;
  end loop;

  if changes ? 't' and exists (
    select 1 from jsonb_array_elements(prior.state->'t') old
    full join jsonb_array_elements(incoming->'t') new on old->>'id' = new->>'id'
    where old is distinct from new and (active_tab = 'd') is distinct from uat_private.planner_done(coalesce(old,new))
  ) then
    raise exception 'planner_tab_forbidden' using errcode = '42501';
  end if;
  if changes ? 'o' and exists (
    select 1 from (
      select item->>'tid' as tid from jsonb_array_elements(changes->'o'->'upsert') item
      union
      select split_part(key,'|',1) from jsonb_array_elements_text(changes->'o'->'remove') as removed(key)
    ) patches
    where not exists (
      select 1 from jsonb_array_elements((prior.state->'t') || (incoming->'t')) clip
      where clip->>'id' = patches.tid and not uat_private.planner_done(clip)
    )
  ) then
    raise exception 'planner_tab_forbidden' using errcode = '42501';
  end if;

  -- A clip or channel can also have references outside the open date range.
  if changes ? 't' then
    select coalesce(jsonb_agg(old->>'id'),'[]'::jsonb) into removed_clips
    from jsonb_array_elements(prior.state->'t') old
    where not exists (select 1 from jsonb_array_elements(incoming->'t') new where new->>'id' = old->>'id');
    incoming := jsonb_set(incoming,'{o}',(
      select coalesce(jsonb_agg(item order by position),'[]'::jsonb)
      from jsonb_array_elements(incoming->'o') with ordinality as row(item,position)
      where not (removed_clips ? (item->>'tid'))));
  end if;
  if changes ? 'ch' then
    select coalesce(jsonb_agg(old->>'id'),'[]'::jsonb) into removed_channels
    from jsonb_array_elements(prior.state->'ch') old
    where not exists (select 1 from jsonb_array_elements(incoming->'ch') new where new->>'id' = old->>'id');
    foreach collection in array array['t','o'] loop
      incoming := jsonb_set(incoming,array[collection],(
        select coalesce(jsonb_agg(case when item->field ?| array(select jsonb_array_elements_text(removed_channels))
          then jsonb_set(item,array[field],coalesce(filtered,'[]'::jsonb)) else item end order by position),'[]'::jsonb)
        from jsonb_array_elements(incoming->collection) with ordinality as row(item,position)
        cross join lateral (select case when collection='t' then 'chs' else 'ch' end as field) key
        cross join lateral (
          select jsonb_agg(channel order by ord) as filtered
          from jsonb_array_elements_text(uat_private.planner_array(item->field)) with ordinality as c(channel,ord)
          where not (removed_channels ? channel)
        ) updated));
    end loop;
  end if;
  if changes ? 'status_changes' then
    if jsonb_typeof(changes->'status_changes') is distinct from 'array' then
      raise exception 'invalid_planner' using errcode = '22023';
    end if;
    for status_change in select item from jsonb_array_elements(changes->'status_changes') item loop
      if jsonb_typeof(status_change) is distinct from 'object'
        or jsonb_typeof(status_change->'to') is distinct from 'string'
        or coalesce(jsonb_typeof(status_change->'from'), '') not in ('string','null') then
        raise exception 'invalid_planner' using errcode = '22023';
      end if;
      foreach collection in array array['t','o'] loop
        incoming := jsonb_set(incoming,array[collection],(
          select coalesce(jsonb_agg(case when
            (item->>'st' = status_change->>'from' or (
              status_change->'from' = 'null'::jsonb and nullif(item->>'st','') is not null
              and not exists (select 1 from jsonb_array_elements(incoming->'st') status where status->>'n' = item->>'st')
            )) and not exists (
              select 1 from jsonb_array_elements(coalesce(changes->collection->'upsert','[]'::jsonb)) edited
              where uat_private.planner_row_key(collection,edited) = uat_private.planner_row_key(collection,item)
            )
            then jsonb_set(item,'{st}',status_change->'to') else item end order by position),'[]'::jsonb)
          from jsonb_array_elements(incoming->collection) with ordinality as row(item,position)));
      end loop;
    end loop;
  end if;
  saved := uat_private.uat_planner_save(expected_version,incoming);
  return saved || jsonb_build_object('can_restore',member.planner_role = 'admin' and active_tab in ('l','c','e','ec')
    and exists (select 1 from uat_private.deleted_clip));
end
$function$;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (25,'76fbfcbbee3a1d9d4619838251e22dae23b806bb05c52da5f2eb69e54f71ebf0','supabase/migrations/20261130100024_production_line_024.sql','9226c40e50b3a08bcdeb8081357bbf4855e7ab06f3e255e3d2cec6ecac84bbfc');
commit;
