begin;
-- UAT read-only cross-project export. Do not project project/stage titles, free text,
-- reasons, links, artifacts or full details. All data selection occurs server-side.
create function public.uat_workflow_kpi(starts_on date, ends_on date, project_filter uuid default null,
 actor_filter uuid default null, role_filter text default null)
returns jsonb language plpgsql stable security definer set search_path='' set timezone='UTC' as $$
declare
  m public.uat_members:=uat_private.require_planner_tab('w');
  lo timestamptz; hi timestamptz; result jsonb;
begin
  if m.system_role not in ('admin','co_admin') then perform uat_private.wf_forbidden(); end if;
  if project_filter is not null and not exists(select from uat_private.workflow_project p
    where p.id=project_filter and uat_private.wf_plans(p,m)) then perform uat_private.wf_forbidden(); end if;
  if starts_on is null or ends_on is null or not isfinite(starts_on) or not isfinite(ends_on)
    or starts_on < date '1900-01-01' or ends_on > date '9999-12-30'
    or ends_on < starts_on or ends_on-starts_on > 365 then
    perform uat_private.wf_invalid('period','Choose an inclusive period of up to 366 days');
  end if;
  if role_filter is not null and role_filter not in ('contributor','reviewer','planner') then
    perform uat_private.wf_invalid('role_filter','Choose a workflow role');
  end if;
  lo:=starts_on::timestamp at time zone 'Asia/Bangkok';
  hi:=(ends_on+1)::timestamp at time zone 'Asia/Bangkok';
  with scope as (
    select e.*,
      case when e.type in ('submitted','extension_requested') then 'contributor'
        when e.type in ('review_approved','returned') then 'reviewer'
        else 'planner' end workflow_role
    from uat_private.workflow_event e
    join uat_private.workflow_project p on p.id=e.project_id
    where p.status<>'draft' and uat_private.wf_plans(p,m)
      and (project_filter is null or p.id=project_filter)
      and (actor_filter is null or e.actor_id=actor_filter)
      and e.created_at>=lo and e.created_at<hi
      and e.type in ('submitted','review_approved','returned','reviewer_replaced',
                     'extension_requested','extension_approved','extension_rejected')
  ), bounded as (
    select * from scope s where role_filter is null or s.workflow_role=role_filter
    order by s.created_at,s.seq limit 10001
  ), evidence as (
    select e.*, p.status project_status, p.config, p.baseline, p.runtime, p.started_at, zz.n, zz.stage, rr.rd, rr.ord,
      sl.slot, sub.item, prior.rd prev_round,
      release.seq release_seq, previous.change prev_change,
      rev_due.change review_change,
      (p.baseline->'stages'->(zz.n-1)->>'review_due') base_review,
      (p.baseline->'stages'->(zz.n-2)->>'review_due') base_previous_review
    from bounded e join uat_private.workflow_project p on p.id=e.project_id
    left join lateral (
      select value stage, ordinality::int n from jsonb_array_elements(p.runtime->'stages') with ordinality
      where value->>'id'=e.detail->>'stage_id'
    ) zz on true
    left join lateral (
      select value rd,ordinality ord from jsonb_array_elements(zz.stage->'rounds') with ordinality
      where value->>'id'=e.detail->>'round_id'
    ) rr on true
    left join lateral (
      select value rd from jsonb_array_elements(zz.stage->'rounds') with ordinality
      where ordinality=rr.ord-1
    ) prior on true
    left join lateral (
      select value slot from jsonb_array_elements(rr.rd->'slots')
      where value->>'id'=e.detail->>'slot_id'
    ) sl on true
    left join lateral (
      select value item from jsonb_array_elements(zz.stage->'submissions')
      where value->>'id'=e.detail->>'revision_id'
    ) sub on true
    left join lateral (
      select a.seq from uat_private.workflow_event a
      where a.project_id=e.project_id and a.seq<e.seq and
      ((a.type='handoff' and a.detail->>'next_stage_id'=e.detail->>'stage_id')
       or (a.type='assigned' and a.detail->>'stage_id'=e.detail->>'stage_id'))
      order by a.seq desc limit 1
    ) release on e.type='submitted' and rr.ord=1
    left join lateral (
      select c.change from uat_private.workflow_event a
      cross join lateral jsonb_array_elements(a.detail->'changes') c(change)
      where a.project_id=e.project_id and a.type='extension_approved' and a.seq<release.seq
        and c.change->>'stage_id'=p.baseline->'stages'->(zz.n-2)->>'id'
        and c.change->>'new_review_due' is distinct from c.change->>'old_review_due'
      order by a.seq desc limit 1
    ) previous on zz.n>1
    left join lateral (
      select c.change from uat_private.workflow_event a
      cross join lateral jsonb_array_elements(a.detail->'changes') c(change)
      where a.project_id=e.project_id and a.type='extension_approved' and a.seq<e.seq
        and c.change->>'stage_id'=e.detail->>'stage_id'
        and c.change->>'new_review_due' is distinct from c.change->>'old_review_due'
      order by a.seq desc limit 1
    ) rev_due on e.type in ('review_approved','returned')
  ), timing as (
    select e.*,
      case when type='submitted' and ord=1 then (stage->>'available_at')::timestamptz
           when type='submitted' and prev_round->>'status'='returned' then (prev_round->>'closed_at')::timestamptz end work_from,
      case when type='submitted' then (item->>'submitted_at')::timestamptz
           when type in ('review_approved','returned') and slot->>'reviewer_id'=actor_id::text then (slot->>'decision_at')::timestamptz end actual_at,
      case when type in ('review_approved','returned') and slot->>'reviewer_id'=actor_id::text
           then coalesce((slot->>'replaced_at')::timestamptz,(rd->>'opened_at')::timestamptz) end review_from,
      case when type='submitted' and ord=1 and release_seq is not null
           then case when n=1 then started_at else uat_private.wf_cutoff(coalesce(prev_change->>'new_review_due',base_previous_review),config->>'cutoff') end end dependency_expected_at,
      case when type='submitted' then item->>'baseline_due_on'
           when type in ('review_approved','returned') then base_review
           when type like 'extension_%' then detail->>'baseline_due_on' end baseline_due,
      case when type='submitted' then item->>'due_on'
           when type in ('review_approved','returned') then coalesce(review_change->>'new_review_due',base_review)
           when type like 'extension_%' then detail->>'current_due_on' end effective_due
    from evidence e
  ), report as (
    select project_id,n stage_number,uat_private.wf_uuid(detail->>'stage_id') stage_id,
      id activity_id,seq::text activity_seq,created_at activity_at,
      (created_at at time zone 'Asia/Bangkok')::date period_day,
      type activity,workflow_role,actor_id,actor_name,project_status project_status_at_export,
      uat_private.wf_uuid(detail->>'revision_id') revision_id, item->'revision' revision_number,
      uat_private.wf_uuid(detail->>'round_id') review_round_id,uat_private.wf_uuid(detail->>'slot_id') review_slot_id,
      uat_private.wf_uuid(detail->>'extension_id') extension_id,
      work_from work_started_at, review_from review_assigned_at, actual_at actual_action_at,
      baseline_due baseline_due_on,effective_due effective_due_on,
      config->>'cutoff' bangkok_cutoff,
      case when type='submitted' then (item->>'baseline_on_time')::boolean
        when type in ('review_approved','returned') and baseline_due is not null then actual_at<uat_private.wf_cutoff(baseline_due,config->>'cutoff') end baseline_on_time,
      case when type='submitted' then (item->>'approved_on_time')::boolean
        when type in ('review_approved','returned') and effective_due is not null then actual_at<uat_private.wf_cutoff(effective_due,config->>'cutoff') end effective_on_time,
      case when actual_at>=work_from then round(extract(epoch from actual_at-work_from),3) end work_elapsed_seconds,
      case when actual_at>=review_from then round(extract(epoch from actual_at-review_from),3) end reviewer_wait_seconds,
      case when work_from is not null and dependency_expected_at is not null then
        round(greatest(0,extract(epoch from work_from-dependency_expected_at)),3) end dependency_delay_seconds,
      case when type='submitted' and ord is not null then (ord>1) end is_rework_submission,
      case when type like 'extension_%' then uat_private.wf_date(detail->>'proposed_due_on') end requested_due_on,
      case when type='extension_approved' then uat_private.wf_date(detail->>'proposed_due_on') end approved_extension_due_on,
      case when type='extension_approved' then jsonb_array_length(detail->'changes') end changed_stage_count,
      case when type in ('submitted','review_approved','returned') then
        case when actual_at is null or not (coalesce(actual_at>=work_from,false) or coalesce(actual_at>=review_from,false))
          then 'unknown_or_legacy' else 'measured' end
        else 'not_applicable' end timing_quality
    from timing
  )
  select coalesce(jsonb_agg(to_jsonb(r) order by r.activity_at,r.activity_seq::bigint),'[]') into result from report r;
  if jsonb_array_length(result)>10000 or octet_length(result::text)>6291456 then
    perform uat_private.wf_invalid('period','Result exceeds the safe export size; narrow the period or filters');
  end if;
  return jsonb_build_object('timezone','Asia/Bangkok','starts_on',starts_on,'ends_on',ends_on,'rows',result);
end $$;
revoke all on function public.uat_workflow_kpi(date,date,uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.uat_workflow_kpi(date,date,uuid,uuid,text) to authenticated;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (30,'678805b7c940cddd28b97da1b3e5a6247180cc1d0c48f10e28cf2486ec7de479','supabase/migrations/20261130100029_production_line_029.sql','8f6b6623e06acc6ba2634c4d9e6d3b2b756b7ec71bbad20807803bb1e81fdd93');
commit;
