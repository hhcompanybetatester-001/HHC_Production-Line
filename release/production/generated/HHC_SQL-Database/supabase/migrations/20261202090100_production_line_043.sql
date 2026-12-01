begin;
-- Additive Production Line workflow evidence v2 for the published video phase-one
-- pattern.  V1 evidence remains byte-for-byte historical and no application role
-- receives access to the private outbox.

alter table uat_private.workflow_evidence_event
  drop constraint workflow_evidence_event_schema_version_check;

alter table uat_private.workflow_evidence_event
  add column stage_type text,
  add column clip_title text,
  add column project_version bigint,
  add column schedule_version bigint,
  add column pattern_id uuid,
  add column pattern_release integer,
  add column scheduled_start_at timestamptz,
  add column original_start_on date,
  add column revised_start_on date,
  add column original_delivery_on date,
  add column revised_delivery_on date,
  add column queue_at timestamptz,
  add column original_due_on date,
  add column revised_due_on date,
  add column responsibility_actor_id uuid,
  add column return_reason text,
  add column rework_queue_at timestamptz,
  add constraint workflow_evidence_event_schema_version_check
    check (schema_version in (1,2)),
  add constraint workflow_evidence_event_v2_stage_type_check
    check (stage_type is null or stage_type in ('video_pod','footage','editor')),
  add constraint workflow_evidence_event_v2_versions_check
    check ((project_version is null or project_version > 0)
      and (schedule_version is null or schedule_version > 0)
      and (pattern_release is null or pattern_release > 0)),
  add constraint workflow_evidence_event_v2_dates_check
    check ((revised_due_on is null or original_due_on is not null)
      and (revised_start_on is null or original_start_on is not null)
      and (revised_delivery_on is null or original_delivery_on is not null)),
  add constraint workflow_evidence_event_v2_return_check
    check (schema_version=1 or
      ((return_reason is not null and rework_queue_at is not null)
        = ((event_type='review_decided' and review_decision='return') is true))),
  add constraint workflow_evidence_event_v2_shape_check
    check (
      (schema_version=1 and stage_type is null and clip_title is null
        and project_version is null and schedule_version is null
        and pattern_id is null and pattern_release is null
        and scheduled_start_at is null
        and original_start_on is null and revised_start_on is null
        and original_delivery_on is null and revised_delivery_on is null
        and queue_at is null
        and original_due_on is null and revised_due_on is null
        and responsibility_actor_id is null and return_reason is null
        and rework_queue_at is null)
      or
      (schema_version=2 and clip_title is not null and project_version is not null
        and pattern_id is not null and pattern_release is not null
        and ((event_type='project_draft_created' and schedule_version is null
              and scheduled_start_at is null)
          or (event_type<>'project_draft_created' and schedule_version is not null
              and scheduled_start_at is not null)))
    );

create function uat_private.enrich_workflow_evidence_v2() returns trigger
language plpgsql set search_path = '' as $$
declare
  source_event uat_private.workflow_event;
  project uat_private.workflow_project;
  started_baseline jsonb;
  snapshot jsonb;
  baseline_snapshot jsonb;
  stage_config jsonb;
  baseline_stage jsonb;
  runtime_stage jsonb;
  review_round jsonb;
  review_slot jsonb;
  current_due date;
  original_due date;
begin
  select * into strict source_event
    from uat_private.workflow_event where id=new.source_event_id;
  select * into strict project
    from uat_private.workflow_project where id=new.project_id;

  if project.plan is null and source_event.type<>'created' then
    select event.detail->'baseline' into started_baseline
      from uat_private.workflow_event event
      where event.project_id=new.project_id and event.type='started'
        and event.seq<=source_event.seq
      order by event.seq desc limit 1;
  end if;
  snapshot:=coalesce(project.plan,source_event.detail->'baseline',started_baseline,project.config);
  if coalesce(snapshot->>'workflow_kind',project.config->>'workflow_kind','')<>'video_phase1' then
    return new;
  end if;

  baseline_snapshot:=coalesce(project.baseline,source_event.detail->'baseline',started_baseline,snapshot);
  if new.stage_id is not null then
    select value into stage_config from jsonb_array_elements(snapshot->'stages')
      where value->>'id'=new.stage_id::text;
    select value into baseline_stage from jsonb_array_elements(baseline_snapshot->'stages')
      where value->>'id'=new.stage_id::text;
    select value into runtime_stage from jsonb_array_elements(project.runtime->'stages')
      where value->>'id'=new.stage_id::text;
  end if;

  new.schema_version:=2;
  new.stage_type:=stage_config->>'stage_type';
  new.clip_title:=project.config->>'title';
  new.project_version:=case when source_event.type='created' then project.version else project.version+1 end;
  new.schedule_version:=case
    when source_event.type='created' then null
    when project.plan is null and source_event.type in ('started','assigned') then 1
    else project.schedule_version
  end;
  new.pattern_id:=new.template_id;
  new.pattern_release:=new.template_release;
  new.scheduled_start_at:=case
    when source_event.type='created' then null
    else coalesce(
      nullif(snapshot->>'scheduled_start_at','')::timestamptz,
      nullif(source_event.detail->>'scheduled_start_at','')::timestamptz,
      case when source_event.type='assigned'
        then nullif(source_event.detail->>'available_at','')::timestamptz end
    )
  end;
  new.original_start_on:=uat_private.wf_date(baseline_snapshot->>'starts_on');
  new.revised_start_on:=case
    when uat_private.wf_date(snapshot->>'starts_on')
      is distinct from uat_private.wf_date(baseline_snapshot->>'starts_on')
    then uat_private.wf_date(snapshot->>'starts_on')
  end;
  new.original_delivery_on:=uat_private.wf_date(baseline_snapshot->>'delivery_on');
  new.revised_delivery_on:=case
    when uat_private.wf_date(snapshot->>'delivery_on')
      is distinct from uat_private.wf_date(baseline_snapshot->>'delivery_on')
    then uat_private.wf_date(snapshot->>'delivery_on')
  end;

  if new.task_kind='work' then
    original_due:=coalesce(
      uat_private.wf_date(baseline_stage->>'work_due'),
      case when new.event_type='work_assigned'
        then uat_private.wf_date(source_event.detail->>'due_on') end
    );
    current_due:=coalesce(
      uat_private.wf_date(stage_config->>'work_due'),
      case when new.event_type='work_assigned'
        then uat_private.wf_date(source_event.detail->>'due_on') end
    );
    new.queue_at:=case
      when new.event_type='work_assigned' then coalesce(
        nullif(source_event.detail->>'queue_at','')::timestamptz,
        nullif(source_event.detail->>'available_at','')::timestamptz,
        source_event.created_at)
      else coalesce(
        nullif(runtime_stage->>'returned_at','')::timestamptz,
        nullif(runtime_stage->>'available_at','')::timestamptz,
        nullif(runtime_stage->>'queue_created_at','')::timestamptz)
    end;
  elsif new.task_kind='review' then
    original_due:=uat_private.wf_date(baseline_stage->>'review_due');
    current_due:=uat_private.wf_date(stage_config->>'review_due');
    if new.event_type='review_assigned' then
      new.queue_at:=source_event.created_at;
    elsif new.event_type='review_reassigned' then
      new.queue_at:=source_event.created_at;
    else
      select value into review_round from jsonb_array_elements(runtime_stage->'rounds')
        where value->>'id'=new.review_round_id::text;
      select value into review_slot from jsonb_array_elements(review_round->'slots')
        where value->>'id'=new.review_slot_id::text;
      new.queue_at:=coalesce(
        nullif(review_slot->>'replaced_at','')::timestamptz,
        nullif(review_round->>'opened_at','')::timestamptz);
    end if;
  end if;
  new.original_due_on:=original_due;
  new.revised_due_on:=case when current_due is distinct from original_due then current_due end;

  new.responsibility_actor_id:=case new.event_type
    when 'work_assigned' then new.recipient_id
    when 'work_submitted' then new.actor_id
    when 'review_assigned' then new.recipient_id
    when 'review_reassigned' then new.recipient_id
    when 'review_decided' then new.actor_id
    when 'review_cancelled' then new.recipient_id
  end;
  if new.event_type='review_decided' and new.review_decision='return' then
    new.return_reason:=uat_private.wf_text(source_event.detail->'reason');
    new.rework_queue_at:=source_event.created_at;
  end if;
  return new;
end $$;

revoke all on function uat_private.enrich_workflow_evidence_v2()
  from public,anon,authenticated,service_role;

create trigger enrich_workflow_evidence_v2
before insert on uat_private.workflow_evidence_event
for each row execute function uat_private.enrich_workflow_evidence_v2();

revoke all on uat_private.workflow_evidence_event
  from public,anon,authenticated,service_role;


-- Production release: preserve installed receipts 2-45 and admit this append-only phase.
alter table uat_private.production_release_phase
  drop constraint production_release_phase_phase_order_check,
  add constraint production_release_phase_phase_order_check check (phase_order between 2 and 46);


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (46,'67b5843fb1e3bf529b432536cc9e891beae328f5164ae269a91427079a5f1828','supabase/migrations/20261202090100_production_line_043.sql','9d16b423f649945462a86a75983a9b2a1e3b5b38a556f059fe1c1aad0e0dbe02');
commit;
