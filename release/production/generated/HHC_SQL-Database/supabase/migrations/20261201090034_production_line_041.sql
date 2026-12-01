begin;
-- Private, source-owned workflow evidence outbox for the coordinated HR receipt.
-- No application role reads or writes these tables directly.

create table uat_private.workflow_evidence_source (
  singleton boolean primary key default true check (singleton),
  source_instance uuid not null default gen_random_uuid(),
  tenant_id uuid,
  source_timezone text not null default 'Asia/Bangkok' check (source_timezone = 'Asia/Bangkok'),
  created_at timestamptz not null default statement_timestamp(),
  tenant_bound_at timestamptz,
  check ((tenant_id is null) = (tenant_bound_at is null))
);

insert into uat_private.workflow_evidence_source(singleton) values (true);

create table uat_private.workflow_template_stage_instance (
  stage_id uuid primary key,
  template_id uuid not null,
  template_release integer not null,
  template_stage_key text not null,
  issued_at timestamptz not null default statement_timestamp(),
  foreign key (template_id,template_release)
    references uat_private.workflow_template_release(template_id,release),
  check (template_stage_key = template_id::text||':'||template_release::text||':'||
    split_part(template_stage_key,':',3)
    and template_stage_key ~ '^[0-9a-f-]{36}:[1-9][0-9]{0,8}:[1-9][0-9]{0,3}$')
);

create table uat_private.workflow_evidence_event (
  event_id uuid primary key default gen_random_uuid(),
  source_event_id uuid not null references uat_private.workflow_event(id),
  source_event_seq bigint not null check (source_event_seq > 0),
  source_ordinal smallint not null check (source_ordinal >= 0),
  schema_version smallint not null default 1 check (schema_version = 1),
  event_type text not null check (event_type in (
    'project_draft_created','project_confirmed','work_assigned','work_submitted',
    'review_assigned','review_reassigned','review_decided','review_cancelled','project_closed'
  )),
  source_event_type text not null check (source_event_type in (
    'created','started','assigned','handoff','submitted','reviewer_replaced',
    'review_approved','returned','closed'
  )),
  source_app text not null default 'production_line' check (source_app = 'production_line'),
  tenant_id uuid,
  source_instance uuid not null,
  source_timezone text not null check (source_timezone = 'Asia/Bangkok'),
  project_id uuid not null references uat_private.workflow_project(id),
  stage_id uuid,
  task_kind text check (task_kind in ('work','review')),
  task_key text check (length(task_key) between 1 and 240),
  template_id uuid,
  template_release integer check (template_release > 0),
  template_stage_key text check (length(template_stage_key) between 40 and 80),
  actor_id uuid not null,
  actor_workflow_role text not null check (actor_workflow_role in ('planner','contributor','reviewer')),
  recipient_id uuid,
  recipient_workflow_role text check (recipient_workflow_role in ('contributor','reviewer')),
  previous_recipient_id uuid,
  submission_id uuid,
  previous_submission_id uuid,
  revision integer check (revision > 0),
  first_submitted_at timestamptz,
  review_round_id uuid,
  review_slot_id uuid,
  review_decision text check (review_decision in ('approve','return')),
  occurred_at timestamptz not null,
  created_at timestamptz not null default statement_timestamp(),
  unique (source_event_id, source_ordinal),
  check ((task_kind is null) = (task_key is null)),
  check ((recipient_id is null) = (recipient_workflow_role is null)),
  check (template_stage_key is null or (template_id is not null and template_release is not null
    and template_stage_key like template_id::text||':'||template_release::text||':%'
    and template_stage_key ~ '^[0-9a-f-]{36}:[1-9][0-9]{0,8}:[1-9][0-9]{0,3}$')),
  check (first_submitted_at is null or first_submitted_at <= occurred_at)
);

create index workflow_evidence_event_project_time
  on uat_private.workflow_evidence_event(project_id, occurred_at, event_id);
create index workflow_evidence_event_reconcile
  on uat_private.workflow_evidence_event(created_at, event_id);

alter table uat_private.workflow_evidence_source enable row level security;
alter table uat_private.workflow_evidence_event enable row level security;
alter table uat_private.workflow_template_stage_instance enable row level security;
revoke all on uat_private.workflow_evidence_source, uat_private.workflow_evidence_event,
  uat_private.workflow_template_stage_instance
  from public, anon, authenticated, service_role;

create function uat_private.guard_workflow_evidence_source() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op='DELETE' or new.singleton is distinct from old.singleton
    or new.source_instance is distinct from old.source_instance
    or new.source_timezone is distinct from old.source_timezone
    or new.created_at is distinct from old.created_at then
    raise exception 'workflow_evidence_source_immutable' using errcode='55000';
  end if;
  if old.tenant_id is not null and (new.tenant_id is distinct from old.tenant_id
    or new.tenant_bound_at is distinct from old.tenant_bound_at) then
    raise exception 'workflow_evidence_source_already_bound' using errcode='55000';
  end if;
  return new;
end $$;
revoke all on function uat_private.guard_workflow_evidence_source()
  from public, anon, authenticated, service_role;
create trigger guard_workflow_evidence_source
before update or delete on uat_private.workflow_evidence_source
for each row execute function uat_private.guard_workflow_evidence_source();

create function uat_private.workflow_template_stage_keys_valid(c jsonb) returns boolean
language plpgsql stable set search_path = '' as $$
declare
  template_uuid uuid;
  template_rev integer;
  stage jsonb;
  stage_key text;
  seen text[] := '{}';
begin
  if not exists(select from jsonb_array_elements(coalesce(c->'stages','[]')) item
    where item ? 'template_stage_key') then return true; end if;
  template_uuid := uat_private.wf_uuid(c #>> '{template_source,id}');
  template_rev := case when c #>> '{template_source,release}' ~ '^[1-9][0-9]{0,8}$'
    then (c #>> '{template_source,release}')::integer end;
  if template_uuid is null or template_rev is null then return false; end if;
  for stage in select value from jsonb_array_elements(c->'stages') loop
    if not stage ? 'template_stage_key' then continue; end if;
    stage_key := stage->>'template_stage_key';
    if jsonb_typeof(stage->'template_stage_key') is distinct from 'string'
      or stage_key=any(seen) or not exists (
        select from uat_private.workflow_template_stage_instance issued
        where issued.stage_id=uat_private.wf_uuid(stage->>'id')
          and issued.template_id=template_uuid and issued.template_release=template_rev
          and issued.template_stage_key=stage_key
      ) then return false; end if;
    seen := array_append(seen,stage_key);
  end loop;
  return true;
end $$;
revoke all on function uat_private.workflow_template_stage_keys_valid(jsonb)
  from public, anon, authenticated, service_role;

create or replace function uat_private.wf_draft(configuration jsonb,prior_policy jsonb,m public.uat_members) returns jsonb
language plpgsql set search_path='' as $$
declare c jsonb; errors jsonb; stages jsonb;
begin
  c:='{"stages":[]}'::jsonb||prior_policy||configuration;
  if jsonb_typeof(c->'stages')='array' and octet_length(c::text)<=262144 then
    select coalesce(jsonb_agg(case when jsonb_typeof(s)='object' and not s ? 'reviewers' then s||'{"reviewers":[]}' else s end order by n),'[]') into stages
      from jsonb_array_elements(c->'stages') with ordinality as t(s,n);
    c:=jsonb_set(c,'{stages}',stages);
  end if;
  errors:=uat_private.wf_draft_errors(c)||uat_private.wf_policy_errors(c);
  if not uat_private.workflow_template_stage_keys_valid(c) then
    errors:=errors||uat_private.wf_error('template_source','Use only server-issued template stage keys');
  end if;
  if errors<>'[]' then raise exception 'workflow_invalid' using errcode='22023',detail=errors::text; end if;
  if m.system_role<>'admin' and uat_private.wf_policy(c)<>prior_policy then perform uat_private.wf_forbidden(); end if;
  return c;
end $$;

create or replace function public.uat_workflow_template_apply(target_template uuid,target_release integer,bindings jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); c jsonb; s jsonb; slot jsonb; items jsonb:='[]'; slots jsonb;
  n int:=0; j int; f text; assignee text; reviewer text; backup text; primaries text[]; backups text[];
  stage_instance uuid; stage_key text;
begin
  if m.system_role not in ('admin','co_admin') then perform uat_private.wf_forbidden(); end if;
  if bindings is null or jsonb_typeof(bindings)<>'object' or octet_length(bindings::text)>8192 then perform uat_private.wf_invalid('bindings','Invalid role assignments'); end if;
  select r.config into c from uat_private.workflow_template t join uat_private.workflow_template_release r on r.template_id=t.id
    where t.id=target_template and r.release=target_release and not t.archived;
  if not found then raise exception 'workflow_not_found' using errcode='PT404'; end if;
  for s in select value from jsonb_array_elements(c->'stages') loop
    f:='stages.'||n; j:=0; slots:='[]'; primaries:=array[]::text[]; backups:=array[]::text[];
    assignee:=uat_private.wft_resolve(s->'assignee',bindings,f||'.assignee');
    for slot in select value from jsonb_array_elements(s->'reviewers') loop
      reviewer:=uat_private.wft_resolve(slot->'reviewer',bindings,f||'.reviewers.'||j||'.reviewer');
      backup:=uat_private.wft_resolve(slot->'backup',bindings,f||'.reviewers.'||j||'.backup');
      if reviewer=assignee or reviewer=any(primaries) or reviewer=any(backups) or
        (backup is not null and (backup=assignee or backup=reviewer or backup=any(primaries))) then
        perform uat_private.wf_invalid(f||'.reviewers.'||j,'Choose distinct contributor, required reviewer and backup assignments');
      end if;
      primaries:=array_append(primaries,reviewer);
      if backup is not null then backups:=array_append(backups,backup); end if;
      slots:=slots||jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'reviewer_id',reviewer,'backup_id',backup));
      j:=j+1;
    end loop;
    stage_instance:=gen_random_uuid();
    stage_key:=target_template::text||':'||target_release::text||':'||(n+1)::text;
    insert into uat_private.workflow_template_stage_instance(stage_id,template_id,template_release,template_stage_key)
      values(stage_instance,target_template,target_release,stage_key);
    items:=items||jsonb_build_array((s-array['assignee','reviewers'])||jsonb_build_object(
      'id',stage_instance,'template_stage_key',stage_key,
      'assignee_id',assignee,'reviewers',slots,'work_due','','review_due','','manual_work_due',false,'manual_review_due',false));
    n:=n+1;
  end loop;
  return jsonb_build_object('template',jsonb_build_object('id',target_template,'release',target_release,
    'name',c->>'name','job_type',c->>'job_type'),'stages',items);
end $$;

create function uat_private.capture_workflow_evidence_events() returns trigger
language plpgsql set search_path = '' as $$
declare
  src uat_private.workflow_evidence_source;
  project uat_private.workflow_project;
  frozen jsonb;
  template_uuid uuid;
  template_rev integer;
  template_stage text;
  stage_uuid uuid;
  round_uuid uuid;
  submission_uuid uuid;
  previous_uuid uuid;
  first_at timestamptz;
  revision_number integer;
  stage_config jsonb;
  prior_stage jsonb;
  prior_submission jsonb;
  round_state jsonb;
  contributor_uuid uuid;
  slot record;
  ordinal smallint := 0;
begin
  select * into strict src from uat_private.workflow_evidence_source where singleton;
  select * into strict project from uat_private.workflow_project where id = new.project_id;
  frozen := coalesce(project.plan, project.config);
  template_uuid := uat_private.wf_uuid(frozen #>> '{template_source,id}');
  template_rev := case
    when frozen #>> '{template_source,release}' ~ '^[1-9][0-9]{0,8}$'
      then (frozen #>> '{template_source,release}')::integer
  end;

  if new.type = 'created' then
    insert into uat_private.workflow_evidence_event(
      source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
      tenant_id,source_instance,source_timezone,project_id,template_id,template_release,
      actor_id,actor_workflow_role,occurred_at
    ) values (
      new.id,new.seq,0,'project_draft_created',new.type,
      src.tenant_id,src.source_instance,src.source_timezone,new.project_id,template_uuid,template_rev,
      new.actor_id,'planner',new.created_at
    ) on conflict (source_event_id,source_ordinal) do nothing;
    return new;
  end if;

  if new.type = 'started' then
    insert into uat_private.workflow_evidence_event(
      source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
      tenant_id,source_instance,source_timezone,project_id,template_id,template_release,
      actor_id,actor_workflow_role,occurred_at
    ) values (
      new.id,new.seq,0,'project_confirmed',new.type,
      src.tenant_id,src.source_instance,src.source_timezone,new.project_id,template_uuid,template_rev,
      new.actor_id,'planner',new.created_at
    ) on conflict (source_event_id,source_ordinal) do nothing;
    return new;
  end if;

  if new.type in ('assigned','handoff') then
    stage_uuid := uat_private.wf_uuid(case when new.type='handoff'
      then new.detail->>'next_stage_id' else new.detail->>'stage_id' end);
    select stage->>'template_stage_key' into template_stage
      from jsonb_array_elements(frozen->'stages') stage where stage->>'id'=stage_uuid::text;
    insert into uat_private.workflow_evidence_event(
      source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
      tenant_id,source_instance,source_timezone,project_id,stage_id,task_kind,task_key,
      template_id,template_release,template_stage_key,actor_id,actor_workflow_role,
      recipient_id,recipient_workflow_role,occurred_at
    ) values (
      new.id,new.seq,0,'work_assigned',new.type,
      src.tenant_id,src.source_instance,src.source_timezone,new.project_id,stage_uuid,'work',
      'workflow:work:'||new.project_id||':'||stage_uuid,
      template_uuid,template_rev,template_stage,new.actor_id,case when new.type='assigned' then 'planner' else 'reviewer' end,
      uat_private.wf_uuid(new.detail->>'assignee_id'),'contributor',new.created_at
    ) on conflict (source_event_id,source_ordinal) do nothing;
    return new;
  end if;

  if new.type = 'submitted' then
    stage_uuid := uat_private.wf_uuid(new.detail->>'stage_id');
    round_uuid := uat_private.wf_uuid(new.detail->>'round_id');
    submission_uuid := uat_private.wf_uuid(new.detail->>'revision_id');
    select stage->>'template_stage_key' into template_stage
      from jsonb_array_elements(frozen->'stages') stage where stage->>'id'=stage_uuid::text;
    revision_number := case when new.detail->>'revision' ~ '^[1-9][0-9]{0,8}$'
      then (new.detail->>'revision')::integer end;
    select submission_id, first_submitted_at into previous_uuid, first_at
      from uat_private.workflow_evidence_event
      where project_id=new.project_id and stage_id=stage_uuid and event_type='work_submitted'
      order by revision desc limit 1;
    if previous_uuid is null and revision_number>1 then
      select stage into prior_stage from jsonb_array_elements(project.runtime->'stages') stage
        where stage->>'id'=stage_uuid::text;
      prior_submission := prior_stage->'submissions'->-1;
      previous_uuid := uat_private.wf_uuid(prior_submission->>'id');
      if previous_uuid is not null and prior_stage->'submissions'->0->>'submitted_at' is not null then
        first_at := (prior_stage->'submissions'->0->>'submitted_at')::timestamptz;
      end if;
    elsif revision_number=1 then
      first_at := new.created_at;
    end if;
    insert into uat_private.workflow_evidence_event(
      source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
      tenant_id,source_instance,source_timezone,project_id,stage_id,task_kind,task_key,
      template_id,template_release,template_stage_key,actor_id,actor_workflow_role,
      submission_id,previous_submission_id,revision,first_submitted_at,review_round_id,occurred_at
    ) values (
      new.id,new.seq,0,'work_submitted',new.type,
      src.tenant_id,src.source_instance,src.source_timezone,new.project_id,stage_uuid,'work',
      'workflow:work:'||new.project_id||':'||stage_uuid,
      template_uuid,template_rev,template_stage,new.actor_id,'contributor',
      submission_uuid,previous_uuid,revision_number,first_at,round_uuid,new.created_at
    ) on conflict (source_event_id,source_ordinal) do nothing;

    for slot in
      select item, position from jsonb_array_elements(
        (select stage->'reviewers' from jsonb_array_elements(frozen->'stages') stage
          where stage->>'id'=stage_uuid::text)
      ) with ordinality as reviewer(item,position)
      order by position
    loop
      ordinal := slot.position::smallint;
      insert into uat_private.workflow_evidence_event(
        source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
        tenant_id,source_instance,source_timezone,project_id,stage_id,task_kind,task_key,
        template_id,template_release,template_stage_key,actor_id,actor_workflow_role,
        recipient_id,recipient_workflow_role,submission_id,revision,review_round_id,
        review_slot_id,occurred_at
      ) values (
        new.id,new.seq,ordinal,'review_assigned',new.type,
        src.tenant_id,src.source_instance,src.source_timezone,new.project_id,stage_uuid,'review',
        'workflow:review:'||round_uuid||':'||(slot.item->>'id'),
        template_uuid,template_rev,template_stage,new.actor_id,'contributor',
        uat_private.wf_uuid(slot.item->>'reviewer_id'),'reviewer',submission_uuid,revision_number,round_uuid,
        uat_private.wf_uuid(slot.item->>'id'),new.created_at
      ) on conflict (source_event_id,source_ordinal) do nothing;
    end loop;
    return new;
  end if;

  if new.type = 'reviewer_replaced' then
    stage_uuid := uat_private.wf_uuid(new.detail->>'stage_id');
    select stage->>'template_stage_key' into template_stage
      from jsonb_array_elements(frozen->'stages') stage where stage->>'id'=stage_uuid::text;
    round_uuid := uat_private.wf_uuid(new.detail->>'round_id');
    submission_uuid := uat_private.wf_uuid(new.detail->>'revision_id');
    select revision into revision_number from uat_private.workflow_evidence_event
      where project_id=new.project_id and submission_id=submission_uuid and event_type='work_submitted';
    insert into uat_private.workflow_evidence_event(
      source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
      tenant_id,source_instance,source_timezone,project_id,stage_id,task_kind,task_key,
      template_id,template_release,template_stage_key,actor_id,actor_workflow_role,
      recipient_id,recipient_workflow_role,previous_recipient_id,submission_id,revision,
      review_round_id,review_slot_id,occurred_at
    ) values (
      new.id,new.seq,0,'review_reassigned',new.type,
      src.tenant_id,src.source_instance,src.source_timezone,new.project_id,stage_uuid,'review',
      'workflow:review:'||round_uuid||':'||(new.detail->>'slot_id'),
      template_uuid,template_rev,template_stage,new.actor_id,'planner',
      uat_private.wf_uuid(new.detail->>'substitute_id'),'reviewer',uat_private.wf_uuid(new.detail->>'old_reviewer_id'),
      submission_uuid,revision_number,round_uuid,uat_private.wf_uuid(new.detail->>'slot_id'),new.created_at
    ) on conflict (source_event_id,source_ordinal) do nothing;
    return new;
  end if;

  if new.type in ('review_approved','returned') then
    stage_uuid := uat_private.wf_uuid(new.detail->>'stage_id');
    round_uuid := uat_private.wf_uuid(new.detail->>'round_id');
    submission_uuid := uat_private.wf_uuid(new.detail->>'revision_id');
    select stage into stage_config from jsonb_array_elements(frozen->'stages') stage
      where stage->>'id'=stage_uuid::text;
    template_stage := stage_config->>'template_stage_key';
    contributor_uuid := uat_private.wf_uuid(stage_config->>'assignee_id');
    select revision into revision_number from uat_private.workflow_evidence_event
      where project_id=new.project_id and submission_id=submission_uuid and event_type='work_submitted';
    insert into uat_private.workflow_evidence_event(
      source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
      tenant_id,source_instance,source_timezone,project_id,stage_id,task_kind,task_key,
      template_id,template_release,template_stage_key,actor_id,actor_workflow_role,
      recipient_id,recipient_workflow_role,submission_id,revision,review_round_id,
      review_slot_id,review_decision,occurred_at
    ) values (
      new.id,new.seq,0,'review_decided',new.type,
      src.tenant_id,src.source_instance,src.source_timezone,new.project_id,stage_uuid,'review',
      'workflow:review:'||round_uuid||':'||(new.detail->>'slot_id'),
      template_uuid,template_rev,template_stage,new.actor_id,'reviewer',
      contributor_uuid,'contributor',submission_uuid,revision_number,round_uuid,
      uat_private.wf_uuid(new.detail->>'slot_id'),case when new.type='returned' then 'return' else 'approve' end,new.created_at
    ) on conflict (source_event_id,source_ordinal) do nothing;

    if new.type='returned' then
      select round into round_state
      from jsonb_array_elements(project.runtime->'stages') stage,
           lateral jsonb_array_elements(stage->'rounds') round
      where stage->>'id'=stage_uuid::text and round->>'id'=round_uuid::text;
      ordinal := 0;
      for slot in
        select item, position from jsonb_array_elements(round_state->'slots') with ordinality sibling(item,position)
        where item->>'status'='pending' and item->>'id' is distinct from new.detail->>'slot_id'
        order by position
      loop
        ordinal := ordinal + 1;
        insert into uat_private.workflow_evidence_event(
          source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
          tenant_id,source_instance,source_timezone,project_id,stage_id,task_kind,task_key,
          template_id,template_release,template_stage_key,actor_id,actor_workflow_role,
          recipient_id,recipient_workflow_role,submission_id,revision,review_round_id,
          review_slot_id,occurred_at
        ) values (
          new.id,new.seq,ordinal,'review_cancelled',new.type,
          src.tenant_id,src.source_instance,src.source_timezone,new.project_id,stage_uuid,'review',
          'workflow:review:'||round_uuid||':'||(slot.item->>'id'),
          template_uuid,template_rev,template_stage,new.actor_id,'reviewer',
          uat_private.wf_uuid(slot.item->>'reviewer_id'),'reviewer',submission_uuid,revision_number,round_uuid,
          uat_private.wf_uuid(slot.item->>'id'),new.created_at
        ) on conflict (source_event_id,source_ordinal) do nothing;
      end loop;
    end if;
    return new;
  end if;

  if new.type='closed' then
    stage_uuid := uat_private.wf_uuid(new.detail->>'stage_id');
    select stage->>'template_stage_key' into template_stage
      from jsonb_array_elements(frozen->'stages') stage where stage->>'id'=stage_uuid::text;
    submission_uuid := uat_private.wf_uuid(new.detail->>'revision_id');
    select revision into revision_number from uat_private.workflow_evidence_event
      where project_id=new.project_id and submission_id=submission_uuid and event_type='work_submitted';
    insert into uat_private.workflow_evidence_event(
      source_event_id,source_event_seq,source_ordinal,event_type,source_event_type,
      tenant_id,source_instance,source_timezone,project_id,stage_id,
      template_id,template_release,template_stage_key,actor_id,actor_workflow_role,
      submission_id,revision,review_round_id,review_slot_id,occurred_at
    ) values (
      new.id,new.seq,0,'project_closed',new.type,
      src.tenant_id,src.source_instance,src.source_timezone,new.project_id,stage_uuid,
      template_uuid,template_rev,template_stage,new.actor_id,'reviewer',
      submission_uuid,revision_number,uat_private.wf_uuid(new.detail->>'round_id'),
      uat_private.wf_uuid(new.detail->>'slot_id'),new.created_at
    ) on conflict (source_event_id,source_ordinal) do nothing;
  end if;
  return new;
end $$;

revoke all on function uat_private.capture_workflow_evidence_events()
  from public, anon, authenticated, service_role;

create function uat_private.reject_workflow_evidence_mutation() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'workflow_evidence_immutable' using errcode = '55000';
end $$;
revoke all on function uat_private.reject_workflow_evidence_mutation()
  from public, anon, authenticated, service_role;

create trigger reject_workflow_evidence_mutation
before update or delete on uat_private.workflow_evidence_event
for each row execute function uat_private.reject_workflow_evidence_mutation();

create trigger capture_workflow_evidence_events
after insert on uat_private.workflow_event
for each row execute function uat_private.capture_workflow_evidence_events();



-- Production release: preserve installed receipts 2-43 and admit this append-only phase.
alter table uat_private.production_release_phase
  drop constraint production_release_phase_phase_order_check,
  add constraint production_release_phase_phase_order_check check (phase_order between 2 and 44);


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (44,'c844c9322334b19674322053e513046d5d12ab06db802662c3669d39528cbfda','supabase/migrations/20261201090034_production_line_041.sql','e738e5d7814e272e9d454da03d7b5ccc8f4f6ef7e26b4959d9eed71d894b1d15');
commit;
