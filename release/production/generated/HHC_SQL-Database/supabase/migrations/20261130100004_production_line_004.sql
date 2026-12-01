begin;
create table uat_private.planner_assignments (
  assignment_key text not null,
  person_id text not null,
  assigned_by_id uuid not null,
  assigned_at timestamptz not null,
  primary key (assignment_key, person_id)
);

create function uat_private.planner_array(value jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof($1) = 'array' then $1 else '[]'::jsonb end
$$;

create function uat_private.planner_iso_date(value text) returns date
language plpgsql immutable strict set search_path = '' as $$
begin
  if value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return null; end if;
  return value::date;
exception when datetime_field_overflow or invalid_datetime_format then
  return null;
end;
$$;

create function uat_private.planner_assignment_keys(snapshot jsonb)
returns table(assignment_key text, person_id text)
language sql immutable set search_path = '' as $$
  select 'work:' || (item->>'id'), person
  from jsonb_array_elements(uat_private.planner_array($1->'w')) work(item)
  cross join lateral jsonb_array_elements_text(uat_private.planner_array(item->'a')) p(person)
  where nullif(item->>'id', '') is not null and nullif(person, '') is not null
  union
  select 'clip-template:' || (item->>'id'), person
  from jsonb_array_elements(uat_private.planner_array($1->'t')) template(item)
  cross join lateral jsonb_array_elements_text(uat_private.planner_array(item->'ded')) p(person)
  where nullif(item->>'id', '') is not null and nullif(person, '') is not null
  union
  select 'clip:' || (item->>'tid') || ':' || (item->>'k') || ':' || coalesce(nullif(item->>'n', ''), '1'), person
  from jsonb_array_elements(uat_private.planner_array($1->'o')) occurrence(item)
  cross join lateral jsonb_array_elements_text(uat_private.planner_array(item->'ed')) p(person)
  where nullif(item->>'tid', '') is not null and nullif(item->>'k', '') is not null
    and nullif(person, '') is not null
$$;

create function uat_private.record_planner_assignments() returns trigger
language plpgsql set search_path = '' as $$
declare
  archived_id text;
begin
  select clip->>'id' into archived_id from uat_private.deleted_clip where singleton;
  with current_keys as materialized (
    select * from uat_private.planner_assignment_keys(new.state)
  ), old_keys as (
    select * from uat_private.planner_assignment_keys(old.state)
  ), cleared as (
    delete from uat_private.planner_assignments current
    where not exists (
      select 1 from current_keys k where (k.assignment_key, k.person_id) = (current.assignment_key, current.person_id)
    )
    -- The last deleted clip may return with its original people and assignment times.
    and not (
      archived_id is not null and split_part(current.assignment_key, ':', 1) in ('clip', 'clip-template')
      and split_part(current.assignment_key, ':', 2) = archived_id
    )
  )
  insert into uat_private.planner_assignments(assignment_key, person_id, assigned_by_id, assigned_at)
  select k.assignment_key, k.person_id, new.updated_by, new.updated_at
  from current_keys k
  left join old_keys prev using (assignment_key, person_id)
  where prev.assignment_key is null and not (
    archived_id is not null and split_part(k.assignment_key, ':', 1) in ('clip', 'clip-template')
    and split_part(k.assignment_key, ':', 2) = archived_id
  )
  on conflict (assignment_key, person_id) do nothing;
  return new;
end;
$$;

-- PostgreSQL fires AFTER triggers alphabetically. The recovery trigger has stored the
-- last deleted template by the time this trigger decides which metadata to keep.
create trigger track_task_assignments
  after update of state on public.uat_planner
  for each row when (new.updated_by is not null and new.version = old.version + 1 and (
    (old.state->'w', old.state->'t', old.state->'o') is distinct from (new.state->'w', new.state->'t', new.state->'o')
  ))
  execute function uat_private.record_planner_assignments();

create function uat_private.planner_tasks(person_id text)
returns table(
  id text, source text, title text, description text, assigned_by_id uuid, assigned_at timestamptz,
  due_at timestamptz, done boolean
)
language sql stable set search_path = '' as $$
  with planner as (
    select state, (statement_timestamp() at time zone 'Asia/Bangkok')::date as today
    from public.uat_planner where id and nullif($1, '') is not null
  ), templates as (
    select item, item->>'id' as type_id, today,
      uat_private.planner_iso_date(item->>'from') as first_day,
      uat_private.planner_iso_date(item->>'to') as last_day,
      uat_private.planner_array(item->'ded') ? $1 as assigned_by_default
    from planner cross join lateral jsonb_array_elements(uat_private.planner_array(state->'t')) template(item)
    where coalesce(item->>'done', '0') not in ('1', 'true') and nullif(item->>'id', '') is not null
  ), details as (
    select item, item->>'tid' as type_id, uat_private.planner_iso_date(item->>'k') as posting_day,
      case when item->>'n' ~ '^[1-9][0-9]{0,3}$' then (item->>'n')::integer else 1 end as seq
    from planner cross join lateral jsonb_array_elements(uat_private.planner_array(state->'o')) occurrence(item)
  ), date_candidates as (
    select t.type_id, expanded.day::date as posting_day
    from templates t
    cross join lateral generate_series(
      (case when t.first_day is not null and t.last_day is not null
              and t.last_day - t.first_day <= 730 then t.first_day
            else greatest(t.first_day, t.today - 90) end)::timestamp,
      (case when t.first_day is not null and t.last_day is not null
              and t.last_day - t.first_day <= 730 then t.last_day
            else least(t.last_day, t.today + 180) end)::timestamp,
      interval '1 day'
    ) as expanded(day)
    where t.assigned_by_default and jsonb_array_length(uat_private.planner_array(
      case when t.item->>'f' = 'm' then t.item->'md' else t.item->'d' end
    )) > 0
    union
    select t.type_id, uat_private.planner_iso_date(d.day)
    from templates t
    cross join lateral jsonb_array_elements_text(uat_private.planner_array(t.item->'dt')) d(day)
    where t.assigned_by_default
    union
    select t.type_id, d.posting_day
    from templates t join details d using (type_id)
    where t.assigned_by_default or uat_private.planner_array(d.item->'ed') ? $1
  ), scheduled_days as (
    select dates.type_id, dates.posting_day, t.item as template
    from date_candidates dates join templates t using (type_id)
    cross join lateral (
      select case when t.item->>'f' = 'm' then uat_private.planner_array(t.item->'md')
                  else uat_private.planner_array(t.item->'d') end as days,
        case when t.item->>'f' = 'm' then extract(day from dates.posting_day)::integer
             else extract(dow from dates.posting_day)::integer end as day_number
    ) as repeat_rule
    where dates.posting_day is not null and (
      uat_private.planner_array(t.item->'dt') ? to_char(dates.posting_day, 'YYYY-MM-DD') or (
        dates.posting_day between coalesce(t.first_day, dates.posting_day) and coalesce(t.last_day, dates.posting_day)
        and (repeat_rule.days @> jsonb_build_array(repeat_rule.day_number) or repeat_rule.days ? repeat_rule.day_number::text)
      )
    )
  ), occurrences as (
    select d.*, 1 as seq, base.item as daily
    from scheduled_days d left join details base
      on (base.type_id, base.posting_day, base.seq) = (d.type_id, d.posting_day, 1)
    where coalesce(base.item->>'skip', '0') not in ('1', 'true')
    union all
    select d.*, extra.seq, extra.item
    from scheduled_days d
    join details extra on (extra.type_id, extra.posting_day) = (d.type_id, d.posting_day) and extra.seq > 1
    left join details base on (base.type_id, base.posting_day, base.seq) = (d.type_id, d.posting_day, 1)
    where coalesce(base.item->>'skip', '0') not in ('1', 'true')
      and coalesce(extra.item->>'skip', '0') not in ('1', 'true')
  ), active_channels as (
    select channel->>'id' as id
    from planner cross join lateral jsonb_array_elements(uat_private.planner_array(state->'ch')) ch(channel)
    where channel->>'on' in ('1', 'true')
  ), clip_rows as (
    select
      'clip:' || o.type_id || ':' || to_char(o.posting_day, 'YYYY-MM-DD') || ':' || o.seq as id,
      'clip'::text as source, coalesce(o.template->>'n', '') as title,
      coalesce(nullif(o.daily->>'note', ''), o.template->>'note', '') as description,
      case when effective.overrides_people then null else 'clip-template:' || o.type_id end as template_key,
      coalesce(uat_private.planner_iso_date(o.daily->>'ete'), uat_private.planner_iso_date(o.daily->>'et'),
        o.posting_day) as due_day,
      (
        exists (
          select 1 from jsonb_array_elements(uat_private.planner_array(p.state->'st')) statuses(status)
          where status->>'n' = coalesce(nullif(o.daily->>'st', ''), o.template->>'st')
          and status->>'d' in ('1', 'true')
        ) or (
          jsonb_array_length(uat_private.planner_array(p.state->'st')) = 0
          and coalesce(nullif(o.daily->>'st', ''), o.template->>'st', '') = 'ลงแล้ว'
        )
      ) as done
    from occurrences o cross join planner p
    cross join lateral (
      select uat_private.planner_array(o.daily->'ed') as editors,
        uat_private.planner_array(o.daily->'ch') as channels,
        (coalesce(o.daily->>'edx', '0') in ('1', 'true')
          or jsonb_array_length(uat_private.planner_array(o.daily->'ed')) > 0) as overrides_people
    ) effective
    where (case when effective.overrides_people then effective.editors
        else uat_private.planner_array(o.template->'ded') end) ? $1
      and exists (
        select 1 from active_channels c
        where (case when jsonb_array_length(effective.channels) > 0 then effective.channels
               else uat_private.planner_array(o.template->'chs') end) ? c.id
      )
  ), work_rows as (
    select 'work:' || (item->>'id') as id, 'work'::text as source,
      coalesce(item->>'n', '') as title, coalesce(item->>'note', '') as description, null::text as template_key,
      coalesce(uat_private.planner_iso_date(item->>'e'), uat_private.planner_iso_date(item->>'s')) as due_day,
      coalesce(item->>'done', '0') in ('1', 'true') as done
    from planner cross join lateral jsonb_array_elements(uat_private.planner_array(state->'w')) work(item)
    where nullif(item->>'id', '') is not null and uat_private.planner_array(item->'a') ? $1
  ), all_rows as (
    select * from clip_rows
    union all
    select * from work_rows
  )
  select r.id, r.source, r.title, r.description,
    coalesce(m.assigned_by_id, inherited.assigned_by_id),
    coalesce(m.assigned_at, inherited.assigned_at),
    (r.due_day + time '23:59:59') at time zone 'Asia/Bangkok',
    r.done
  from all_rows r
  left join uat_private.planner_assignments m on (m.assignment_key, m.person_id) = (r.id, $1)
  left join uat_private.planner_assignments inherited on (inherited.assignment_key, inherited.person_id) = (r.template_key, $1);
$$;

revoke all on uat_private.planner_assignments from public, anon, authenticated;
revoke all on function uat_private.planner_array(jsonb), uat_private.planner_iso_date(text),
  uat_private.planner_assignment_keys(jsonb), uat_private.record_planner_assignments(),
  uat_private.planner_tasks(text) from public, anon, authenticated;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (5,'88ff9c9119e6abea4544a64b2abd310dd9ce82e8bfcc5278ee655e8aec896ad2','supabase/migrations/20261130100004_production_line_004.sql','b0805a063488b1b9409599d1289ded6430f0829268d3822424d7132597374195');
commit;
