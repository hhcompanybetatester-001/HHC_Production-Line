begin;
create function uat_private.planner_row_key(collection text, item jsonb) returns text
language sql immutable set search_path = '' as $$
  select case when collection = 'o'
    then (item->>'tid') || '|' || (item->>'k') || '|' || (item->>'n')
    else item->>'id' end
$$;

create function uat_private.planner_done(item jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(item->>'done', '0') in ('1','true')
$$;

create function uat_private.planner_slice_state(snapshot jsonb, active_tab text, starts_on date, ends_on date)
returns jsonb language sql stable set search_path = '' as $$
  with templates as materialized (
    select item, position
    from jsonb_array_elements(snapshot->'t') with ordinality as clip(item, position)
    where active_tab <> 'w' and uat_private.planner_done(item) = (active_tab = 'd')
  ), daily as materialized (
    select row.item, row.position, row.item->>'tid' as tid, row.item->>'k' as key_day,
      uat_private.planner_iso_date(row.item->>'k') as posting_day,
      uat_private.planner_iso_date(row.item->>'et') as edit_day,
      uat_private.planner_iso_date(row.item->>'ete') as edit_end
    from jsonb_array_elements(snapshot->'o') with ordinality as row(item, position)
    join templates on templates.item->>'id' = row.item->>'tid'
    where active_tab not in ('w','d')
  ), matching_days as (
    -- Keep the whole posting-day group so an override or skipped base row still applies to its siblings.
    select distinct tid, key_day from daily
    where posting_day between starts_on and ends_on
      or (active_tab in ('e','ec','k','tm')
        and coalesce(edit_day, posting_day) <= ends_on
        and greatest(edit_end, coalesce(edit_day, posting_day)) >= starts_on)
  ), work as (
    select item, position
    from jsonb_array_elements(snapshot->'w') with ordinality as job(item, position)
    where active_tab in ('w','e','ec','k','tm')
      and uat_private.planner_iso_date(item->>'s') <= ends_on
      and coalesce(uat_private.planner_iso_date(item->>'e'),uat_private.planner_iso_date(item->>'s')) >= starts_on
  )
  select jsonb_build_object(
    't', coalesce((select jsonb_agg(item order by position) from templates), '[]'::jsonb),
    'o', coalesce((select jsonb_agg(item order by position)
      from daily join matching_days using (tid,key_day)), '[]'::jsonb),
    'w', coalesce((select jsonb_agg(case
      when active_tab in ('e','ec') then jsonb_build_object('id',item->'id','s',item->'s','e',item->'e','h',item->'h','a',item->'a')
      when active_tab = 'k' then item - 'note'
      else item end order by position) from work), '[]'::jsonb),
    'ch', case when active_tab = 'w' then '[]'::jsonb else snapshot->'ch' end,
    'st', case when active_tab = 'w' then '[]'::jsonb else snapshot->'st' end,
    'pp', snapshot->'pp',
    'cfg', case when active_tab in ('e','ec','k','tm') and snapshot->'cfg' ? 'wd'
      then jsonb_build_object('wd', snapshot->'cfg'->'wd') else '{}'::jsonb end
  )
$$;

create function public.uat_planner_slice(active_tab text, starts_on date, ends_on date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.require_planner_tab(active_tab);
  exports text[] := array[]::text[];
begin
  if active_tab is null or active_tab not in ('l','c','s','d','w','e','ec','k','tm')
    or starts_on is null or ends_on is null or not isfinite(starts_on) or not isfinite(ends_on)
    or ends_on - starts_on not between 0 and 670 then
    raise exception 'invalid_planner_range' using errcode = '22023';
  end if;
  if active_tab in ('l','c','s','d','e','ec','tm') then exports := array['ch','t']; end if;
  if active_tab in ('l','c','s','e','ec','tm') then exports := exports || array['o']; end if;
  if active_tab in ('w','tm') then exports := exports || array['w']; end if;
  if active_tab = 'tm' then exports := exports || array['pp']; end if;
  if member.planner_role = 'admin' and active_tab in ('e','ec') then exports := exports || array['settings']; end if;
  return (
    select jsonb_build_object('version', p.version, 'planner_tabs', member.planner_tabs,
      'state', case when member.planner_role = 'admin' and active_tab in ('e','ec')
        then jsonb_set(uat_private.planner_slice_state(p.state, active_tab, starts_on, ends_on),
          '{cfg}', p.state->'cfg')
        else uat_private.planner_slice_state(p.state, active_tab, starts_on, ends_on) end,
      'directory', case when active_tab = 'tm' then uat_private.planner_directory(p.state)
        else uat_private.planner_directory(p.state) - 'groups' end,
      'export_tables', exports,
      'can_restore', member.planner_role = 'admin' and active_tab in ('l','c','e','ec')
        and exists (select 1 from uat_private.deleted_clip))
    from public.uat_planner p where id
  );
end
$$;

create function uat_private.apply_planner_rows(previous jsonb, collection text, delta jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  additions jsonb;
  removals jsonb := delta->'remove';
  merged jsonb;
begin
  if jsonb_typeof(delta) is distinct from 'object' or delta - array['upsert','remove'] <> '{}'::jsonb
    or jsonb_typeof(delta->'upsert') is distinct from 'array'
    or jsonb_typeof(removals) is distinct from 'array'
    or exists (select 1 from jsonb_array_elements(removals) item where jsonb_typeof(item) <> 'string')
    or exists (
      select 1 from jsonb_array_elements(delta->'upsert') item
      group by uat_private.planner_row_key(collection,item)
      having count(*) > 1 or uat_private.planner_row_key(collection,item) is null
    ) then
    raise exception 'invalid_planner' using errcode = '22023';
  end if;
  select coalesce(jsonb_object_agg(uat_private.planner_row_key(collection,item),item),'{}'::jsonb)
  into additions from jsonb_array_elements(delta->'upsert') item;

  with old_rows as materialized (
    select item, uat_private.planner_row_key(collection,item) as key, position
    from jsonb_array_elements(previous) with ordinality as row(item,position)
  ), old_keys as (
    select coalesce(jsonb_object_agg(key,true),'{}'::jsonb) as known from old_rows
  ), all_rows as (
    select coalesce(additions->key,item) as item, 0 as portion, position
    from old_rows where not (removals ? key)
    union all
    select item, 1, position
    from jsonb_array_elements(delta->'upsert') with ordinality as row(item,position), old_keys
    where not (known ? uat_private.planner_row_key(collection,item))
  )
  select coalesce(jsonb_agg(item order by portion,position),'[]'::jsonb) into merged from all_rows;
  return merged;
end
$$;

create function public.uat_planner_patch(expected_version integer, active_tab text, changes jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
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
      if jsonb_typeof(changes->'cfg') is distinct from 'object' or changes->'cfg' - 'wd' <> '{}'::jsonb then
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
      select 1 from jsonb_array_elements(prior.state->'t' || incoming->'t') clip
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
$$;

create function public.uat_planner_restore_scoped(expected_version integer, active_tab text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if active_tab is null or active_tab not in ('l','c','e','ec') then
    raise exception 'planner_tab_forbidden' using errcode = '42501';
  end if;
  perform uat_private.require_planner_tab(active_tab);
  return uat_private.uat_planner_restore_clip(expected_version) - 'state' - 'directory';
end
$$;

revoke all on function uat_private.planner_row_key(text,jsonb), uat_private.planner_done(jsonb),
  uat_private.planner_slice_state(jsonb,text,date,date), uat_private.apply_planner_rows(jsonb,text,jsonb)
from public, anon, authenticated;
revoke all on function public.uat_planner_slice(text,date,date), public.uat_planner_patch(integer,text,jsonb),
  public.uat_planner_restore_scoped(integer,text)
from public, anon, authenticated;
grant execute on function public.uat_planner_slice(text,date,date), public.uat_planner_patch(integer,text,jsonb),
  public.uat_planner_restore_scoped(integer,text)
to authenticated;

revoke all on function public.uat_planner_read(), public.uat_planner_read_tab(text), public.uat_planner_open_tab(text),
  public.uat_planner_save(integer,jsonb), public.uat_planner_save_tab(integer,jsonb,text),
  public.uat_planner_save_with_recovery(integer,jsonb), public.uat_planner_restore_clip(integer)
from public, anon, authenticated;

-- The Worker caps each patch; the complete stored planner can grow beyond one request.
create or replace function uat_private.uat_planner_save(expected_version integer, incoming jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
  current_plan public.uat_planner;
  item jsonb;
  collection text;
begin
  if member.planner_role = 'none' then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  if incoming is null or jsonb_typeof(incoming) <> 'object'
    or jsonb_typeof(incoming->'cfg') is distinct from 'object' then
    raise exception 'invalid_planner' using errcode = '22023';
  end if;
  foreach collection in array array['ch','t','o','w','pp','st'] loop
    if jsonb_typeof(incoming->collection) is distinct from 'array' then
      raise exception 'invalid_planner' using errcode = '22023';
    end if;
    for item in select value from jsonb_array_elements(incoming->collection) loop
      if jsonb_typeof(item) <> 'object'
        or (item ? 'c' and coalesce(item->>'c','') !~ '^#[a-fA-F0-9]{3}([a-fA-F0-9]{3})?$')
        or (collection in ('t','ch','w','pp') and coalesce(item->>'id','') !~ '^[a-zA-Z0-9_-]{1,100}$')
        or (collection = 'o' and (
          coalesce(item->>'tid','') !~ '^[a-zA-Z0-9_-]{1,100}$'
          or coalesce(item->>'k','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          or coalesce(item->>'n','') !~ '^[1-9][0-9]{0,3}$'
        )) then
        raise exception 'invalid_planner' using errcode = '22023';
      end if;
    end loop;
    if collection <> 'st' and exists (
      select 1 from jsonb_array_elements(incoming->collection) value
      group by (case when collection = 'o' then concat_ws('/', value->>'tid', value->>'k', value->>'n') else value->>'id' end)
      having count(*) > 1
    ) then
      raise exception 'invalid_planner' using errcode = '22023';
    end if;
  end loop;
  select * into current_plan from public.uat_planner where id for update;
  if current_plan.version is distinct from expected_version then
    raise exception 'planner_conflict' using errcode = '40001';
  end if;
  if member.planner_role = 'team' then
    perform uat_private.check_team_plan(current_plan.state, incoming, member.planner_person_id);
  end if;
  update public.uat_planner set state = incoming, version = version + 1,
    updated_at = now(), updated_by = member.user_id where id
    returning * into current_plan;
  insert into public.uat_planner_changes values (current_plan.version, member.user_id);
  return jsonb_build_object('version', current_plan.version);
end;
$$;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (17,'7549f5332113c9ba2562d3cc0ac3be7252e06a7f00cec17c138870ab3644c052','supabase/migrations/20261130100016_production_line_016.sql','ebf06ec6fa62dce66b839a27613085f39e6b9b5abc45b8289944d40725f0b675');
commit;
