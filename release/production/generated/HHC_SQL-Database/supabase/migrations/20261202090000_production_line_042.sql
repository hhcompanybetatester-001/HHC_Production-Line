begin;
-- Additive Production video workflow phase 1. Existing workflow projects and
-- templates continue through their pre-phase-1 functions unchanged.

create table uat_private.workflow_planner_entitlement (
  user_id uuid primary key references public.uat_members(user_id) on delete cascade,
  enabled boolean not null default true,
  source text not null check (source collate "C" ~ '^[a-z][a-z0-9._:-]{0,63}$'),
  updated_at timestamptz not null default statement_timestamp()
);
alter table uat_private.workflow_planner_entitlement enable row level security;
revoke all on uat_private.workflow_planner_entitlement from public,anon,authenticated,service_role;

create function uat_private.wf_can_plan(m public.uat_members) returns boolean
language sql stable set search_path='' as $$
  select m.system_role in ('admin','co_admin') or exists(
    select from uat_private.workflow_planner_entitlement e where e.user_id=m.user_id and e.enabled
  )
$$;

create or replace function uat_private.wf_eligible(person text, planner boolean default false) returns boolean
language sql stable set search_path='' as $$
  select exists(select from public.uat_members m where m.user_id=uat_private.wf_uuid(person) and m.active
    and m.deleted_at is null and m.planner_role in ('team','admin') and 'w'=any(m.planner_tabs)
    and (not planner or uat_private.wf_can_plan(m)))
$$;

create or replace function uat_private.wf_person(m public.uat_members) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('user_id',m.user_id,'username',m.username,'full_name',m.full_name,
    'planner_person_id',m.planner_person_id,'can_plan',uat_private.wf_can_plan(m))
$$;

create or replace function uat_private.wf_plans(p uat_private.workflow_project,m public.uat_members) returns boolean
language sql stable set search_path='' as $$
  select m.system_role='admin' or (uat_private.wf_can_plan(m) and p.planner_id=m.user_id)
$$;

create or replace function public.uat_workflow_context() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); can_plan boolean:=uat_private.wf_can_plan(m);
begin
  return jsonb_build_object('profile',jsonb_build_object('user_id',m.user_id,'full_name',m.full_name,'username',m.username,
    'system_role',m.system_role,'planner_role',m.planner_role),'can_create',can_plan,
    'can_settings',m.system_role='admin','defaults',(select policy||jsonb_build_object('version',version) from uat_private.workflow_defaults),
    'people',case when can_plan then uat_private.wf_people() else '[]'::jsonb end);
end $$;

create or replace function public.uat_workflow_templates() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w');
begin
  if not uat_private.wf_can_plan(m) then perform uat_private.wf_forbidden(); end if;
  return (select jsonb_build_object('templates',coalesce(jsonb_agg(
    jsonb_build_object('id',t.id,'release',t.release,'archived',t.archived,'config',r.config,'published_at',r.published_at)
    || case when m.system_role='admin' then jsonb_build_object('version',t.version,'draft',t.config,'edited_at',t.edited_at) else '{}'::jsonb end
    order by lower(coalesce(r.config->>'job_type',t.config->>'job_type')),lower(coalesce(r.config->>'name',t.config->>'name')),t.id),'[]'))
  from uat_private.workflow_template t
  left join uat_private.workflow_template_release r on r.template_id=t.id and r.release=t.release
  where m.system_role='admin' or (not t.archived and t.release>0));
end $$;

create or replace function public.uat_workflow_preview(configuration jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w');
begin
  if not uat_private.wf_can_plan(m) then perform uat_private.wf_forbidden(); end if;
  return uat_private.wf_preview(configuration);
end $$;

create or replace function public.uat_workflow_command(target_project uuid,expected_version bigint,action text,payload jsonb,request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); p uat_private.workflow_project; planner uuid; existing boolean;
  retry boolean; policy jsonb; c jsonb; idx int; info jsonb; stage_id text:=payload->>'stage_id'; reason text:=uat_private.wf_text(payload->'reason');
  input_bytes int:=octet_length(payload::text);
begin
  if target_project is null or expected_version is null or expected_version<0 or jsonb_typeof(payload) is distinct from 'object' or input_bytes>300000 then
    perform uat_private.wf_invalid('payload','Supply a bounded JSON command, project UUID and version');
  end if;
  retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));
  select * into p from uat_private.workflow_project where id=target_project for update; existing:=found;
  if action='create' then
    if not uat_private.wf_can_plan(m) then perform uat_private.wf_forbidden(); end if;
    if retry then return public.uat_workflow_detail(target_project); end if;
    if existing or expected_version<>0 then perform uat_private.wf_conflict(); end if;
    planner:=case when payload ? 'planner_id' then uat_private.wf_uuid(payload->>'planner_id') else m.user_id end;
    if m.system_role<>'admin' and planner is distinct from m.user_id then perform uat_private.wf_forbidden(); end if;
    if not uat_private.wf_eligible(planner::text,true) then perform uat_private.wf_invalid('planner_id','Select an active planner'); end if;
    select d.policy into policy from uat_private.workflow_defaults d;
    c:=uat_private.wf_draft(payload->'config',policy,m);
    insert into uat_private.workflow_project(id,planner_id,config,version) values(target_project,planner,c,1) on conflict do nothing;
    if not found then perform uat_private.wf_conflict(); end if;
    perform uat_private.wf_event(target_project,m,'created',jsonb_build_object('planner_id',planner,'title',c->'title'));
    return uat_private.wf_command_detail(target_project,input_bytes);
  end if;
  if not existing or not uat_private.wf_access(p,m) then perform uat_private.wf_forbidden(); end if;
  if action in ('start','save_draft','replace_reviewer','decide_extension') and not uat_private.wf_plans(p,m) then perform uat_private.wf_forbidden(); end if;
  if retry then return public.uat_workflow_detail(target_project); end if;
  if p.version<>expected_version then perform uat_private.wf_conflict(); end if;
  idx:=(p.runtime->>'current_index')::int;
  if p.plan->>'stage_flow'='dependencies' and action in ('submit','decide','replace_reviewer','request_extension','decide_extension') then
    if action='decide_extension' then
      select x.value->>'stage_id' into stage_id from jsonb_array_elements(p.runtime->'extensions') x(value)
      where x.value->>'id'=payload->>'extension_id';
    end if;
    select (n-1)::int into idx from jsonb_array_elements(p.runtime->'stages') with ordinality x(stage,n)
       where stage->>'id'=stage_id and stage->>'status' in ('assigned','review');
    if idx is null then perform uat_private.wf_conflict();end if;
    p.runtime:=jsonb_set(p.runtime,'{current_index}',to_jsonb(idx));
  end if;
  if action='save_draft' then
    if p.status<>'draft' then perform uat_private.wf_conflict(); end if;
    p.config:=uat_private.wf_draft(payload->'config',uat_private.wf_policy(p.config),m);
    perform uat_private.wf_event(p.id,m,'draft_saved',jsonb_build_object('title',p.config->'title'));
  elsif action='start' then p:=uat_private.wf_start(p,m);
  else
    if p.status<>'active' then perform uat_private.wf_conflict(); end if;
    if action in ('submit','decide','replace_reviewer','request_extension') and stage_id is distinct from p.runtime->'stages'->idx->>'id' then perform uat_private.wf_conflict(); end if;
    case action
      when 'submit' then p:=uat_private.wf_submit(p,m,payload);
      when 'decide','replace_reviewer' then p:=uat_private.wf_review(p,m,action,payload);
      when 'request_extension','decide_extension' then p:=uat_private.wf_extension(p,m,action,payload);
      when 'blocker' then
        if coalesce(reason,'')='' then perform uat_private.wf_invalid('reason','Enter the blocker'); end if;
        if stage_id is not null and not exists(select from jsonb_array_elements(p.plan->'stages') s where s->>'id'=stage_id) then perform uat_private.wf_invalid('stage_id','Choose a stage in this project'); end if;
        info:=jsonb_build_object('id',gen_random_uuid(),'stage_id',stage_id,'reason',reason,'created_at',statement_timestamp(),'actor_id',m.user_id);
        p.runtime:=jsonb_insert(p.runtime,'{blockers,-1}',info,true); perform uat_private.wf_event(p.id,m,'blocker',info);
      else perform uat_private.wf_invalid('action','Unknown workflow command');
    end case;
  end if;
  if p.plan->>'stage_flow'='dependencies' and p.status='active' then
    p.runtime:=jsonb_set(p.runtime,'{current_index}',to_jsonb(uat_private.wf_graph_primary(p)));
  end if;
  update uat_private.workflow_project set config=p.config,plan=p.plan,baseline=p.baseline,runtime=p.runtime,status=p.status,
    version=p.version+1,schedule_version=p.schedule_version,started_at=p.started_at,delivered_at=p.delivered_at,closed_at=p.closed_at where id=p.id;
  return uat_private.wf_command_detail(target_project,input_bytes);
end $$;

revoke all on function uat_private.wf_can_plan(public.uat_members)
  from public,anon,authenticated,service_role;

alter function uat_private.wft_validate(jsonb,boolean) rename to wft_validate_pre_video_phase1;

create function uat_private.wft_validate(c jsonb,publish boolean)
returns void language plpgsql set search_path='' as $$
declare s jsonb; normalized jsonb:='[]'; normalized_stage jsonb; lead_slots jsonb;
  expected_types text[]:=array['video_pod','footage','editor'];
  expected_modes text[]:=array['review','submit','review'];
  keys text[]:='{}'; n int:=0; key text;
begin
  if coalesce(c->>'workflow_kind','')<>'video_phase1' then
    perform uat_private.wft_validate_pre_video_phase1(c,publish);
    return;
  end if;
  if c is null or jsonb_typeof(c)<>'object' or octet_length(c::text)>32768 or
      c-array['name','job_type','workflow_kind','required_window_days','stages']<>'{}' or
      jsonb_typeof(c->'required_window_days') is distinct from 'number' or
      c->>'required_window_days'<>'7' or jsonb_typeof(c->'stages') is distinct from 'array' or
      jsonb_array_length(c->'stages')<>3 then
    perform uat_private.wf_invalid('config','Invalid video phase 1 template');
  end if;
  lead_slots:=c#>'{stages,2,reviewers}';
  for s in select value from jsonb_array_elements(c->'stages') loop
    if jsonb_typeof(s)<>'object' or
       s-array['stage_key','stage_type','completion_mode','title','brief','deliverable','submission_kind',
         'work_weight','review_weight','min_work_days','min_review_days','assignee','reviewers']<>'{}' then
      perform uat_private.wf_invalid('stages.'||n,'Invalid video stage fields');
    end if;
    key:=s->>'stage_key';
    if jsonb_typeof(s->'stage_key') is distinct from 'string' or key !~ '^[a-z][a-z0-9-]{0,63}$' or key=any(keys) then
      perform uat_private.wf_invalid('stages.'||n||'.stage_key','Use a unique stable stage key');
    end if;
    if s->>'stage_type' is distinct from expected_types[n+1] or
       s->>'completion_mode' is distinct from expected_modes[n+1] then
      perform uat_private.wf_invalid('stages.'||n||'.stage_type','Keep the Video Pod, Footage, Editor pattern order');
    end if;
    if s->>'completion_mode'='submit' then
      if s->'reviewers'<>'[]'::jsonb or s->'review_weight'<>'0'::jsonb or s->'min_review_days'<>'0'::jsonb then
        perform uat_private.wf_invalid('stages.'||n||'.reviewers','A submit-through stage cannot create a review slot');
      end if;
      if jsonb_typeof(lead_slots) is distinct from 'array' or jsonb_array_length(lead_slots)=0 then
        perform uat_private.wf_invalid('stages.2.reviewers','Select the Lead reviewer');
      end if;
    end if;
    keys:=array_append(keys,key);
    normalized_stage:=s-array['stage_key','stage_type','completion_mode'];
    if s->>'completion_mode'='submit' then
      normalized_stage:=normalized_stage||jsonb_build_object('review_weight',1,'min_review_days',1,'reviewers',lead_slots);
    end if;
    normalized:=normalized||jsonb_build_array(normalized_stage);
    n:=n+1;
  end loop;
  perform uat_private.wft_validate_pre_video_phase1(
    jsonb_build_object('name',c->'name','job_type',c->'job_type','stages',normalized),publish);
end $$;

alter function public.uat_workflow_template_apply(uuid,integer,jsonb)
  rename to uat_workflow_template_apply_pre_video_phase1;

create or replace function public.uat_workflow_template_apply_pre_video_phase1(
  target_template uuid,target_release integer,bindings jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); c jsonb; s jsonb; slot jsonb; items jsonb:='[]'; slots jsonb;
  n int:=0; j int; f text; assignee text; reviewer text; backup text; primaries text[]; backups text[];
  stage_instance uuid; stage_key text;
begin
  if not uat_private.wf_can_plan(m) then perform uat_private.wf_forbidden(); end if;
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

create function public.uat_workflow_template_apply(target_template uuid,target_release integer,bindings jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare result jsonb; source_config jsonb; materialized jsonb;
begin
  result:=public.uat_workflow_template_apply_pre_video_phase1(target_template,target_release,bindings);
  select r.config into source_config from uat_private.workflow_template_release r
    where r.template_id=target_template and r.release=target_release;
  if source_config->>'workflow_kind'='video_phase1' then
    select jsonb_agg((stage-'stage_key')||jsonb_build_object('pattern_stage_key',stage->'stage_key') order by n)
      into materialized from jsonb_array_elements(result->'stages') with ordinality x(stage,n);
    result:=jsonb_set(result,'{stages}',materialized);
    result:=jsonb_set(result,'{template}',(result->'template')||jsonb_build_object(
      'workflow_kind','video_phase1','required_window_days',source_config->'required_window_days'));
  end if;
  return result;
end $$;

revoke all on function uat_private.wft_validate(jsonb,boolean),
  public.uat_workflow_template_apply(uuid,integer,jsonb),
  public.uat_workflow_template_apply_pre_video_phase1(uuid,integer,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.uat_workflow_template_apply(uuid,integer,jsonb) to authenticated;

create function uat_private.wf_video_pattern_errors(c jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare errors jsonb:='[]'; source_config jsonb; stage jsonb; source_stage jsonb;
  v_template_id uuid; v_template_release integer; n int:=0; field text; key text;
begin
  if coalesce(c->>'workflow_kind','')<>'video_phase1' then return errors; end if;
  if coalesce(c->>'stage_flow','linear')<>'linear' then
    errors:=errors||uat_private.wf_error('stage_flow','Video phase 1 uses the published ordered flow');
  end if;
  if jsonb_typeof(c->'required_window_days') is distinct from 'number' or c->>'required_window_days'<>'7' then
    errors:=errors||uat_private.wf_error('required_window_days','Use the published seven-day video pattern');
  end if;
  if jsonb_typeof(c->'template_source') is distinct from 'object' or
     jsonb_typeof(c->'template_source'->'id') is distinct from 'string' or
     jsonb_typeof(c->'template_source'->'release') is distinct from 'number' then
    return errors||uat_private.wf_error('template_source','Select a published video pattern');
  end if;
  v_template_id:=uat_private.wf_uuid(c->'template_source'->>'id');
  if v_template_id is null or c->'template_source'->>'release' !~ '^[1-9][0-9]{0,3}$' then
    return errors||uat_private.wf_error('template_source','Select a published video pattern');
  end if;
  v_template_release:=(c->'template_source'->>'release')::integer;
  select r.config into source_config from uat_private.workflow_template_release r
    where r.template_id=v_template_id and r.release=v_template_release;
  if not found or source_config->>'workflow_kind'<>'video_phase1' or
     c->'template_source'->>'workflow_kind'<>'video_phase1' or
     c->'template_source'->'required_window_days' is distinct from source_config->'required_window_days' or
     c->'required_window_days' is distinct from source_config->'required_window_days' or
     jsonb_typeof(c->'stages') is distinct from 'array' or
     jsonb_array_length(c->'stages')<>jsonb_array_length(source_config->'stages') then
    return errors||uat_private.wf_error('template_source','The project must retain its published pattern snapshot');
  end if;
  for stage in select value from jsonb_array_elements(c->'stages') loop
    source_stage:=source_config->'stages'->n; field:='stages.'||n;
    if stage->>'pattern_stage_key' is distinct from source_stage->>'stage_key' or
       stage->>'stage_type' is distinct from source_stage->>'stage_type' or
       stage->>'completion_mode' is distinct from source_stage->>'completion_mode' then
      errors:=errors||uat_private.wf_error('template_source','The stage identity does not match the published pattern');
    end if;
    foreach key in array array['title','brief','deliverable','submission_kind','work_weight','review_weight','min_work_days','min_review_days'] loop
      if stage->key is distinct from source_stage->key then
        errors:=errors||uat_private.wf_error(field||'.'||key,'Keep the published stage definition');
      end if;
    end loop;
    if stage->>'completion_mode'='submit' and stage->'reviewers'<>'[]'::jsonb then
      errors:=errors||uat_private.wf_error(field||'.reviewers','A submit-through stage has no review slot');
    elsif stage->>'completion_mode'='review' and
          (jsonb_typeof(stage->'reviewers') is distinct from 'array' or jsonb_array_length(stage->'reviewers')=0) then
      errors:=errors||uat_private.wf_error(field||'.reviewers','Select at least one Lead reviewer');
    end if;
    n:=n+1;
  end loop;
  return errors;
end $$;
revoke all on function uat_private.wf_video_pattern_errors(jsonb) from public,anon,authenticated,service_role;

alter function uat_private.wf_preview(jsonb,boolean) rename to wf_preview_pre_video_phase1;

create function uat_private.wf_preview(c jsonb,check_people boolean default true) returns jsonb
language plpgsql stable set search_path='' as $$
declare errors jsonb; suggestions jsonb:='[]'; stage jsonb; slot jsonb; suggestion jsonb;
  total numeric:=0; cumulative numeric:=0; wt numeric; minimum_days numeric; offset_days int;
  first_day date:=uat_private.wf_date(c->>'starts_on'); last_day date:=uat_private.wf_date(c->>'delivery_on');
  window_days int; previous date:=first_day; prev_offset int:=0; effective_offset int;
  actual date; suggested date; kind text; field text; i int:=0; j int; policy_errors jsonb;
  required_days int; warning jsonb:=null;
begin
  if coalesce(c->>'workflow_kind','')<>'video_phase1' then
    return uat_private.wf_preview_pre_video_phase1(c,check_people);
  end if;
  errors:=uat_private.wf_draft_errors(c)||uat_private.wf_video_pattern_errors(c);
  if errors<>'[]' then
    return jsonb_build_object('valid',false,'errors',errors,'suggestions',suggestions,'window_days',null,'schedule_warning',null);
  end if;
  policy_errors:=uat_private.wf_policy_errors(c); errors:=errors||policy_errors;
  if uat_private.wf_text(c->'brief') is null then errors:=errors||uat_private.wf_error('brief','Enter the project brief'); end if;
  if first_day is null then errors:=errors||uat_private.wf_error('starts_on','Enter an ISO start date'); end if;
  if last_day is null or first_day is null or last_day<=first_day then
    errors:=errors||uat_private.wf_error('delivery_on','Choose a final date after the project start');
  elsif policy_errors='[]' then
    window_days:=uat_private.wf_day_count(first_day,last_day,c->'day_policy');
  end if;
  required_days:=(c->>'required_window_days')::integer;
  if window_days is not null and window_days<required_days then
    warning:=jsonb_build_object('code','short_window','required_window_days',required_days,'window_days',window_days);
  end if;
  for stage in select value from jsonb_array_elements(c->'stages') loop
    total:=total+uat_private.wf_weight(stage->'work_weight');
    if stage->>'completion_mode'='review' then total:=total+uat_private.wf_weight(stage->'review_weight'); end if;
  end loop;
  for stage in select value from jsonb_array_elements(c->'stages') loop
    field:='stages.'||i;
    foreach kind in array array['title','brief','deliverable'] loop
      if uat_private.wf_text(stage->kind) is null then errors:=errors||uat_private.wf_error(field||'.'||kind,'Enter '||kind); end if;
    end loop;
    if coalesce(stage->>'submission_kind','') not in ('text','file','link') then errors:=errors||uat_private.wf_error(field||'.submission_kind','Select text, file or link'); end if;
    if check_people and not uat_private.wf_eligible(stage->>'assignee_id') then errors:=errors||uat_private.wf_error(field||'.assignee_id','Select an eligible assignee'); end if;
    j:=0;
    for slot in select value from jsonb_array_elements(stage->'reviewers') loop
      foreach kind in array array['reviewer_id','backup_id'] loop
        if kind='backup_id' and coalesce(slot->>kind,'')='' then continue; end if;
        if (check_people and not uat_private.wf_eligible(slot->>kind)) or slot->>kind=stage->>'assignee_id' or
          exists(select from jsonb_array_elements(stage->'reviewers') required
            where required->>'reviewer_id'=slot->>kind and (kind='backup_id' or required->>'id'<>slot->>'id')) then
          errors:=errors||uat_private.wf_error(field||'.reviewers.'||j||'.'||kind,'Select a distinct eligible person other than the assignee');
        end if;
      end loop;
      j:=j+1;
    end loop;
    suggestion:=jsonb_build_object('stage_id',stage->'id');
    foreach kind in array array['work','review'] loop
      if kind='review' and stage->>'completion_mode'='submit' then continue; end if;
      wt:=uat_private.wf_weight(stage->(kind||'_weight'));
      minimum_days:=uat_private.wf_weight(stage->('min_'||kind||'_days'));
      if wt is null then errors:=errors||uat_private.wf_error(field||'.'||kind||'_weight','Enter a positive interval weight'); end if;
      if minimum_days is null or minimum_days<>trunc(minimum_days) then errors:=errors||uat_private.wf_error(field||'.min_'||kind||'_days','Enter a positive whole number of days'); end if;
      cumulative:=cumulative+coalesce(wt,0); offset_days:=floor(coalesce(window_days,0)*cumulative/nullif(total,0));
      suggested:=uat_private.wf_day_at(first_day,last_day,offset_days,c->'day_policy');
      if kind='review' and i=jsonb_array_length(c->'stages')-1 then suggested:=last_day; end if;
      suggestion:=suggestion||jsonb_build_object(kind||'_offset',offset_days,kind||'_due',suggested);
      if stage->('manual_'||kind||'_due')='true' then actual:=uat_private.wf_date(stage->>(kind||'_due')); else actual:=suggested; end if;
      if policy_errors='[]' and actual is not null then effective_offset:=uat_private.wf_day_count(first_day,actual,c->'day_policy'); end if;
      if actual is null or actual<first_day or actual>last_day or actual<=previous or effective_offset-prev_offset<minimum_days or
        (kind='review' and i=jsonb_array_length(c->'stages')-1 and actual<>last_day) then
        errors:=errors||uat_private.wf_error(field||'.'||kind||'_due','Select an ordered date inside the project window with the required interval; final review must match delivery');
      end if;
      previous:=actual; prev_offset:=effective_offset;
    end loop;
    suggestions:=suggestions||jsonb_build_array(suggestion); i:=i+1;
  end loop;
  return jsonb_build_object('valid',errors='[]','errors',errors,'suggestions',suggestions,
    'window_days',window_days,'schedule_warning',warning);
end $$;
revoke all on function uat_private.wf_preview(jsonb,boolean) from public,anon,authenticated,service_role;

alter function uat_private.wf_start(uat_private.workflow_project,public.uat_members)
  rename to wf_start_pre_video_phase1;

create function uat_private.wf_start(p uat_private.workflow_project,m public.uat_members)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare preview jsonb; stage jsonb; suggestion jsonb; kind text; i int:=0;
  now_at timestamptz:=statement_timestamp(); scheduled_at timestamptz; queue_at timestamptz; resolution jsonb;
begin
  if coalesce(p.config->>'workflow_kind','')<>'video_phase1' then
    return uat_private.wf_start_pre_video_phase1(p,m);
  end if;
  preview:=uat_private.wf_preview(p.config);
  if p.status<>'draft' then perform uat_private.wf_conflict(); end if;
  if not uat_private.wf_eligible(p.planner_id::text,true) then perform uat_private.wf_invalid('planner_id','Select an active planner'); end if;
  if preview->'valid'<>'true' then raise exception 'workflow_invalid' using errcode='22023',detail=(preview->'errors')::text; end if;
  if preview->'schedule_warning' is not null and preview->'schedule_warning'<>'null'::jsonb then
    resolution:=p.config->'short_window_resolution';
    if jsonb_typeof(resolution) is distinct from 'object' or resolution<>jsonb_build_object('mode','manual_due_dates') or
       exists(select from jsonb_array_elements(p.config->'stages') s where s->'manual_work_due' is distinct from 'true'::jsonb or
         (s->>'completion_mode'='review' and s->'manual_review_due' is distinct from 'true'::jsonb)) then
      perform uat_private.wf_invalid('short_window_resolution','Reschedule or confirm every manual stage deadline');
    end if;
  elsif p.config ? 'short_window_resolution' then
    p.config:=p.config-'short_window_resolution';
  end if;
  scheduled_at:=((p.config->>'starts_on')::date::timestamp at time zone 'Asia/Bangkok');
  queue_at:=greatest(now_at,scheduled_at);
  p.config:=p.config||jsonb_build_object('scheduled_start_at',scheduled_at);
  for stage in select value from jsonb_array_elements(p.config->'stages') loop
    suggestion:=preview->'suggestions'->i;
    stage:=jsonb_set(stage,'{work_due}',case when stage->'manual_work_due'='true'::jsonb then stage->'work_due' else suggestion->'work_due' end);
    if stage->>'completion_mode'='review' then
      stage:=jsonb_set(stage,'{review_due}',case when stage->'manual_review_due'='true'::jsonb then stage->'review_due' else suggestion->'review_due' end);
    else
      stage:=jsonb_set(stage,'{review_due}','null'::jsonb);
    end if;
    p.config:=jsonb_set(p.config,array['stages',i::text],stage);
    p.runtime:=jsonb_insert(p.runtime,'{stages,-1}',jsonb_build_object(
      'id',stage->'id','status',case when i=0 then 'assigned' else 'waiting' end,
      'available_at',case when i=0 then queue_at end,'queue_created_at',case when i=0 then now_at end,
      'submissions','[]'::jsonb,'rounds','[]'::jsonb,'approved_revision_id',null,'approved_at',null),true);
    i:=i+1;
  end loop;
  p.status:='active'; p.started_at:=now_at; p.plan:=p.config; p.baseline:=p.config; p.schedule_version:=1;
  perform uat_private.wf_event(p.id,m,'started',jsonb_build_object('baseline',p.baseline,
    'scheduled_start_at',scheduled_at,'queue_at',queue_at));
  perform uat_private.wf_event(p.id,m,'assigned',jsonb_build_object(
    'stage_id',p.plan#>'{stages,0,id}','stage_type',p.plan#>'{stages,0,stage_type}',
    'assignee_id',p.plan#>'{stages,0,assignee_id}','due_on',p.plan#>'{stages,0,work_due}',
    'available_at',queue_at,'queue_at',queue_at));
  return p;
end $$;
revoke all on function uat_private.wf_start(uat_private.workflow_project,public.uat_members) from public,anon,authenticated,service_role;

alter function uat_private.wf_submit(uat_private.workflow_project,public.uat_members,jsonb)
  rename to wf_submit_pre_video_phase1;

create function uat_private.wf_submit(p uat_private.workflow_project,m public.uat_members,input jsonb)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare idx int:=(p.runtime->>'current_index')::int; available_at timestamptz;
  s jsonb:=p.runtime->'stages'->idx; cfg jsonb:=p.plan->'stages'->idx;
  ids jsonb:=coalesce(input->'artifact_ids','[]'); sub jsonb; rd jsonb; slots jsonb;
  rid uuid:=gen_random_uuid(); round_id uuid; info jsonb; x jsonb; i int:=0;
  now_at timestamptz:=statement_timestamp(); next_cfg jsonb; next_stage jsonb;
begin
  available_at:=(s->>'available_at')::timestamptz;
  if available_at is not null and statement_timestamp()<available_at then perform uat_private.wf_conflict(); end if;
  if coalesce(p.plan->>'workflow_kind','')<>'video_phase1' then
    return uat_private.wf_submit_pre_video_phase1(p,m,input);
  end if;
  if cfg->>'assignee_id'<>m.user_id::text then perform uat_private.wf_forbidden(); end if;
  if s->>'status'<>'assigned' then perform uat_private.wf_conflict(); end if;
  if jsonb_typeof(ids) is distinct from 'array' then perform uat_private.wf_invalid('artifact_ids','Supply a list of uploaded artifacts'); end if;
  if jsonb_array_length(ids)>20 or exists(select from jsonb_array_elements_text(ids) v group by v having count(*)>1) then
    perform uat_private.wf_invalid('artifact_ids','Use up to 20 unique artifacts');
  end if;
  if exists(select from jsonb_array_elements_text(ids) v where not exists(select from uat_private.workflow_artifact a
    where a.id=uat_private.wf_uuid(v) and a.uploaded and a.owner_id=m.user_id and a.project_id=p.id and a.stage_id=uat_private.wf_uuid(cfg->>'id'))) then
    perform uat_private.wf_invalid('artifact_ids','Each file needs a verified upload belonging to this stage');
  end if;
  if cfg->>'submission_kind'='text' and uat_private.wf_text(input->'body') is null then perform uat_private.wf_invalid('body','Enter the submission text'); end if;
  if cfg->>'submission_kind' in ('file','link') and ids='[]' then perform uat_private.wf_invalid('artifact_ids','Upload a retained evidence file'); end if;
  if (cfg->>'submission_kind'='link' or coalesce(input->>'link','')<>'') and
    (coalesce(input->>'link','') !~* '^https?://[^/[:space:]]+[^[:space:]]*$' or length(input->>'link')>4096) then
    perform uat_private.wf_invalid('link','Enter an HTTP(S) reference URL');
  end if;
  sub:=jsonb_build_object('id',rid,'revision',jsonb_array_length(s->'submissions')+1,
    'body',input->>'body','link',input->>'link','artifact_ids',ids,'submitted_at',now_at,
    'queue_at',coalesce(s->'returned_at',s->'available_at',s->'queue_created_at'),
    'submitted_by',m.user_id,'due_on',cfg->'work_due','baseline_due_on',p.baseline->'stages'->idx->'work_due',
    'baseline_on_time',now_at<uat_private.wf_cutoff(p.baseline->'stages'->idx->>'work_due',p.config->>'cutoff'),
    'approved_on_time',now_at<uat_private.wf_cutoff(cfg->>'work_due',p.config->>'cutoff'));
  if cfg->>'completion_mode'='review' then
    round_id:=gen_random_uuid();
    select jsonb_agg(jsonb_build_object('id',r->'id','reviewer_id',r->'reviewer_id','original_reviewer_id',r->'reviewer_id',
      'backup_id',r->'backup_id','status','pending','decision_at',null,'reason',null) order by n)
      into slots from jsonb_array_elements(cfg->'reviewers') with ordinality as t(r,n);
    rd:=jsonb_build_object('id',round_id,'revision_id',rid,'status','pending','opened_at',now_at,'closed_at',null,
      'due_on',cfg->'review_due','baseline_due_on',p.baseline->'stages'->idx->'review_due','slots',slots);
    s:=s||jsonb_build_object('status','review','rounds',(s->'rounds')||jsonb_build_array(rd),
      'submissions',(s->'submissions')||jsonb_build_array(sub));
  elsif cfg->>'completion_mode'='submit' then
    s:=s||jsonb_build_object('status','completed','completed_at',now_at,'completed_submission_id',rid,
      'approved_revision_id',rid,'submissions',(s->'submissions')||jsonb_build_array(sub));
  else
    perform uat_private.wf_invalid('completion_mode','Choose a published completion mode');
  end if;
  p.runtime:=jsonb_set(p.runtime,array['stages',idx::text],s);
  update uat_private.workflow_artifact a set submitted=true where ids ? a.id::text;
  info:=jsonb_build_object('stage_id',s->'id','stage_type',cfg->'stage_type',
    'completion_mode',cfg->'completion_mode','revision_id',rid,'revision',sub->'revision',
    'submitted_at',now_at,'submitted_by',m.user_id,'due_on',sub->'due_on','artifact_ids',ids);
  if round_id is not null then info:=info||jsonb_build_object('round_id',round_id); end if;
  perform uat_private.wf_event(p.id,m,'submitted',info);
  for x in select value from jsonb_array_elements(p.runtime->'extensions') loop
    if x->>'stage_id'=s->>'id' and x->>'status'='pending' then
      x:=x||jsonb_build_object('status','superseded','decided_at',now_at,'decision_by',m.user_id,'decision_reason','Stage submitted');
      p.runtime:=jsonb_set(p.runtime,array['extensions',i::text],x);
      perform uat_private.wf_event(p.id,m,'extension_superseded',info||jsonb_build_object('extension_id',x->'id','reason','Stage submitted'));
    end if;
    i:=i+1;
  end loop;
  if cfg->>'completion_mode'='submit' then
    next_cfg:=p.plan->'stages'->(idx+1);
    if next_cfg is null then perform uat_private.wf_invalid('completion_mode','A submit-through stage needs a downstream stage'); end if;
    p.runtime:=jsonb_set(p.runtime,'{current_index}',to_jsonb(idx+1));
    next_stage:=(p.runtime->'stages'->(idx+1))||jsonb_build_object(
      'status','assigned','available_at',now_at,'queue_created_at',now_at);
    p.runtime:=jsonb_set(p.runtime,array['stages',(idx+1)::text],next_stage);
    perform uat_private.wf_event(p.id,m,'handoff',jsonb_build_object(
      'stage_id',s->'id','stage_type',cfg->'stage_type','completion_mode','submit',
      'revision_id',rid,'next_stage_id',next_cfg->'id','next_stage_type',next_cfg->'stage_type',
      'assignee_id',next_cfg->'assignee_id','due_on',next_cfg->'work_due','available_at',now_at,'queue_at',now_at));
  end if;
  return p;
end $$;
revoke all on function uat_private.wf_submit(uat_private.workflow_project,public.uat_members,jsonb) from public,anon,authenticated,service_role;

alter function uat_private.wf_review(uat_private.workflow_project,public.uat_members,text,jsonb)
  rename to wf_review_pre_video_phase1;

create function uat_private.wf_review(p uat_private.workflow_project,m public.uat_members,operation text,input jsonb)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare prior_index int:=(p.runtime->>'current_index')::int; next_index int; next_stage jsonb;
begin
  p:=uat_private.wf_review_pre_video_phase1(p,m,operation,input);
  if coalesce(p.plan->>'workflow_kind','')='video_phase1' then
    next_index:=(p.runtime->>'current_index')::int;
    if next_index>prior_index then
      next_stage:=p.runtime->'stages'->next_index;
      if next_stage->'queue_created_at' is null or next_stage->'queue_created_at'='null'::jsonb then
        next_stage:=next_stage||jsonb_build_object('queue_created_at',next_stage->'available_at');
        p.runtime:=jsonb_set(p.runtime,array['stages',next_index::text],next_stage);
      end if;
    end if;
  end if;
  return p;
end $$;
revoke all on function uat_private.wf_review(uat_private.workflow_project,public.uat_members,text,jsonb) from public,anon,authenticated,service_role;

alter function uat_private.wf_extension(uat_private.workflow_project,public.uat_members,text,jsonb)
  rename to wf_extension_pre_video_phase1;

create function uat_private.wf_extension(p uat_private.workflow_project,m public.uat_members,operation text,input jsonb)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare idx int:=(p.runtime->>'current_index')::int; available_at timestamptz;
begin
  if coalesce(p.plan->>'workflow_kind','')='video_phase1' and operation='request_extension' then
    available_at:=(p.runtime->'stages'->idx->>'available_at')::timestamptz;
    if available_at is not null and statement_timestamp()<available_at then perform uat_private.wf_conflict(); end if;
  end if;
  return uat_private.wf_extension_pre_video_phase1(p,m,operation,input);
end $$;
revoke all on function uat_private.wf_extension(uat_private.workflow_project,public.uat_members,text,jsonb) from public,anon,authenticated,service_role;

alter function public.uat_workflow_detail(uuid) rename to uat_workflow_detail_pre_video_phase1;

create function public.uat_workflow_detail(target_project uuid) returns jsonb
language plpgsql stable security definer set search_path='' set timezone='UTC' as $$
declare result jsonb; idx int; available_at timestamptz;
begin
  result:=public.uat_workflow_detail_pre_video_phase1(target_project);
  if coalesce(result#>>'{plan,workflow_kind}','')='video_phase1' and result->>'status'='active' then
    idx:=(result#>>'{runtime,current_index}')::integer;
    available_at:=(result#>>array['runtime','stages',idx::text,'available_at'])::timestamptz;
    if available_at is not null and statement_timestamp()<available_at then
      result:=jsonb_set(result,'{capabilities,submit}','false'::jsonb);
      result:=jsonb_set(result,'{capabilities,extend}','false'::jsonb);
    end if;
  end if;
  return result;
end $$;
revoke all on function public.uat_workflow_detail(uuid),
  public.uat_workflow_detail_pre_video_phase1(uuid) from public,anon,authenticated,service_role;
grant execute on function public.uat_workflow_detail(uuid) to authenticated;

create or replace function public.uat_workflow_list(after_project uuid default null,page_size integer default 50) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); p uat_private.workflow_project; projects jsonb:='[]'; tasks jsonb:='[]'; notices jsonb:='[]';
  idx int; s jsonb; cfg jsonb; rd jsonb; sl jsonb; x jsonb; task jsonb; pending jsonb; recent_notices jsonb; owner boolean;
  page_ids uuid[]; total bigint; more boolean; cursor_id uuid;
begin
  if page_size is null or page_size not between 1 and 50 then perform uat_private.wf_invalid('page_size','Request between 1 and 50 projects'); end if;
  with scoped as materialized (
    select wp.id from uat_private.workflow_project wp where uat_private.wf_access(wp,m)
  )
  select count(*),array(select id from scoped where after_project is null or id>after_project order by id limit page_size+1)
    into total,page_ids from scoped;
  more:=cardinality(page_ids)>page_size;
  if more then cursor_id:=page_ids[page_size]; page_ids:=page_ids[1:page_size]; end if;
  for p in select * from uat_private.workflow_project wp where wp.id=any(page_ids) order by wp.id loop
    owner:=uat_private.wf_plans(p,m); idx:=(p.runtime->>'current_index')::int; s:=p.runtime->'stages'->idx;
    cfg:=coalesce(p.plan,p.config)->'stages'->idx; rd:=s->'rounds'->-1;
    projects:=projects||jsonb_build_array(jsonb_build_object('id',p.id,'title',left(p.config->>'title',240),'status',p.status,'version',p.version,
      'planner_id',p.planner_id,'starts_on',uat_private.wf_date(p.config->>'starts_on'),
      'delivery_on',uat_private.wf_date(coalesce(p.plan,p.config)->>'delivery_on'),'current_stage',s->'id'));
    for idx in select case when p.plan->>'stage_flow'='dependencies' then (n-1)::int else (p.runtime->>'current_index')::int end
      from generate_series(1,case when p.plan->>'stage_flow'='dependencies' then jsonb_array_length(p.runtime->'stages') else 1 end) n
    loop
      s:=p.runtime->'stages'->idx; cfg:=coalesce(p.plan,p.config)->'stages'->idx; rd:=s->'rounds'->-1;
      select coalesce(jsonb_agg(slot->'reviewer_id'),'[]') into pending from jsonb_array_elements(rd->'slots') slot where slot->>'status'='pending';
      task:=jsonb_build_object('project_id',p.id,'stage_id',cfg->'id','title',left(cfg->>'title',240),'title_truncated',length(cfg->>'title')>240,
        'brief',left(cfg->>'brief',1024),'brief_truncated',length(cfg->>'brief')>1024,
        'deliverable',left(cfg->>'deliverable',1024),'deliverable_truncated',length(cfg->>'deliverable')>1024,
        'due_on',cfg->'work_due','available_at',s->'available_at','pending_reviewers',pending,'slot_id',null,'round_id',null,'revision_id',null);
      if p.status='active' and s->>'status'='assigned' then
        if cfg->>'assignee_id'=m.user_id::text and coalesce((s->>'available_at')::timestamptz<=statement_timestamp(),true) then
          tasks:=tasks||jsonb_build_array(task||jsonb_build_object('kind','work','id',p.id||':'||(cfg->>'id'),
            'available_at',coalesce(s->'returned_at',s->'available_at'),'revision_id',case when idx>0 then p.runtime->'stages'->(idx-1)->'approved_revision_id' end));
        end if;
        if owner then
          for x in select * from jsonb_array_elements(p.runtime->'extensions') where value->>'status'='pending' and value->>'stage_id'=cfg->>'id' loop
            tasks:=tasks||jsonb_build_array(task||jsonb_build_object('kind','extension','id',x->'id','extension_id',x->'id','available_at',x->'requested_at'));
          end loop;
        end if;
      elsif p.status='active' and s->>'status'='review' then
        for sl in select * from jsonb_array_elements(rd->'slots') where value->>'status'='pending' loop
          if sl->>'reviewer_id'=m.user_id::text then
            tasks:=tasks||jsonb_build_array(task||jsonb_build_object('kind','review','id',(rd->>'id')||':'||(sl->>'id'),'slot_id',sl->'id','round_id',rd->'id',
              'revision_id',rd->'revision_id','due_on',cfg->'review_due','available_at',coalesce(sl->'replaced_at',rd->'opened_at')));
          end if;
          if owner and statement_timestamp()>=uat_private.wf_cutoff(cfg->>'review_due',p.config->>'cutoff') and
            not uat_private.wf_can_substitute(sl->>'backup_id',cfg->>'assignee_id',rd->'slots') then
            notices:=notices||jsonb_build_array(jsonb_build_object('id',(rd->>'id')||':'||(sl->>'id'),'project_id',p.id,'stage_id',cfg->'id','kind','overdue_review',
              'created_at',uat_private.wf_cutoff(cfg->>'review_due',p.config->>'cutoff'))
              ||uat_private.wf_inbox_message('Review overdue with no available backup: '||(cfg->>'title')));
          end if;
        end loop;
      end if;
    end loop;
    select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'project_id',p.id,'kind',e.type,'created_at',e.created_at)
      ||uat_private.wf_inbox_message(e.type||' — '||coalesce(e.reason,'')) order by e.seq desc),'[]') into recent_notices
      from (select id,type,created_at,seq,detail->>'reason' as reason from uat_private.workflow_event
        where project_id=p.id and (detail->'notify_ids') ? m.user_id::text order by seq desc limit 20) e;
    notices:=notices||recent_notices;
  end loop;
  return jsonb_build_object('projects',projects,'tasks',tasks,'notifications',notices,'total_projects',total,'has_more',more,'next_cursor',cursor_id);
end $$;

create function uat_private.wf_tasks_v2_projects(m public.uat_members,task_view text,project_ids uuid[])
returns jsonb language plpgsql stable set search_path='' set timezone='UTC' as $$
declare p uat_private.workflow_project;
  cfg jsonb; baseline jsonb; s jsonb; sub jsonb; rd jsonb; sl jsonb; ext jsonb;
  prior_submission jsonb; prior_round jsonb;
  rows jsonb:='[]'; selected jsonb:='[]'; item jsonb; common jsonb; task_key text; cursor_key text;
  idx int; current_due jsonb; original_due jsonb; revision_value jsonb;
begin
  if task_view not in ('active','completed') or project_ids is null then
    perform uat_private.wf_invalid('task_page','Request a valid Production task page');
  end if;
  for p in select * from uat_private.workflow_project wp
    where wp.id=any(project_ids) and uat_private.wf_access(wp,m) order by wp.id loop
    if coalesce(p.plan->>'workflow_kind','')<>'video_phase1' then continue; end if;
    for idx in 0..jsonb_array_length(p.runtime->'stages')-1 loop
      s:=p.runtime->'stages'->idx; cfg:=p.plan->'stages'->idx; baseline:=p.baseline->'stages'->idx;
      common:=jsonb_build_object('project_id',p.id,'stage_id',cfg->'id','stage_type',cfg->'stage_type',
        'title',cfg->'title','clip_title',p.config->'title','brief',cfg->'brief','deliverable',cfg->'deliverable',
        'project_version',p.version,'responsibility_actor_id',null,'queue_at',null,
        'original_due_on',null,'revised_due_on',null,'submission_id',null,'revision',null,
        'round_id',null,'slot_id',null,'previous_submission_id',null,'previous_round_id',null,
        'completed_at',null,'due_on',null,'available_at',null);
      if task_view='active' then
        if p.status='active' and s->>'status'='assigned' and cfg->>'assignee_id'=m.user_id::text and
           coalesce((s->>'available_at')::timestamptz<=statement_timestamp(),true) then
          original_due:=baseline->'work_due'; current_due:=cfg->'work_due';
          task_key:='workflow:work:'||p.id::text||':'||(cfg->>'id'); cursor_key:=task_key;
          prior_submission:=case when s->>'returned_at' is not null then s->'submissions'->-1 end;
          prior_round:=case when s->>'returned_at' is not null then s->'rounds'->-1 end;
          item:=common||jsonb_build_object('task_key',task_key,'cursor_key',cursor_key,'kind','work',
            'responsibility_actor_id',m.user_id,'queue_at',coalesce(s->'returned_at',s->'available_at',s->'queue_created_at'),
            'original_due_on',original_due,'revised_due_on',case when current_due is distinct from original_due then current_due end,
            'previous_submission_id',prior_submission->'id','previous_round_id',prior_round->'id',
            'due_on',current_due,'available_at',coalesce(s->'returned_at',s->'available_at'));
          rows:=rows||jsonb_build_array(item);
        end if;
        if p.status='active' and s->>'status'='review' then
          rd:=s->'rounds'->-1;
          for sl in select value from jsonb_array_elements(rd->'slots') where value->>'status'='pending' and value->>'reviewer_id'=m.user_id::text loop
            select value->'revision' into revision_value from jsonb_array_elements(s->'submissions')
              where value->>'id'=rd->>'revision_id';
            original_due:=rd->'baseline_due_on'; current_due:=rd->'due_on';
            select value into prior_submission from jsonb_array_elements(s->'submissions')
              where (value->>'revision')::integer=(revision_value#>>'{}')::integer-1;
            select value into prior_round from jsonb_array_elements(s->'rounds')
              where value->>'revision_id'=prior_submission->>'id';
            task_key:='workflow:review:'||(rd->>'id')||':'||(sl->>'id'); cursor_key:=task_key;
            item:=common||jsonb_build_object('task_key',task_key,'cursor_key',cursor_key,'kind','review',
              'responsibility_actor_id',m.user_id,'queue_at',coalesce(sl->'replaced_at',rd->'opened_at'),
              'original_due_on',original_due,'revised_due_on',case when current_due is distinct from original_due then current_due end,
              'submission_id',rd->'revision_id','revision',revision_value,'round_id',rd->'id','slot_id',sl->'id',
              'previous_submission_id',prior_submission->'id','previous_round_id',prior_round->'id',
              'due_on',current_due,'available_at',coalesce(sl->'replaced_at',rd->'opened_at'));
            rows:=rows||jsonb_build_array(item);
          end loop;
        end if;
        if p.status='active' and s->>'status'='assigned' and uat_private.wf_plans(p,m) then
          for ext in select value from jsonb_array_elements(p.runtime->'extensions')
            where value->>'status'='pending' and value->>'stage_id'=cfg->>'id' loop
            original_due:=baseline->'work_due'; current_due:=cfg->'work_due';
            task_key:='workflow:extension:'||(ext->>'id'); cursor_key:=task_key;
            item:=common||jsonb_build_object('task_key',task_key,'cursor_key',cursor_key,'kind','extension',
              'extension_id',ext->'id','responsibility_actor_id',m.user_id,'queue_at',ext->'requested_at',
              'original_due_on',original_due,'revised_due_on',case when current_due is distinct from original_due then current_due end,
              'due_on',current_due,'available_at',ext->'requested_at');
            rows:=rows||jsonb_build_array(item);
          end loop;
        end if;
      else
        if cfg->>'assignee_id'=m.user_id::text then
          for sub in select value from jsonb_array_elements(s->'submissions') where value->>'submitted_by'=m.user_id::text loop
            original_due:=sub->'baseline_due_on'; current_due:=sub->'due_on';
            select value into prior_submission from jsonb_array_elements(s->'submissions')
              where (value->>'revision')::integer=(sub->>'revision')::integer-1;
            select value into prior_round from jsonb_array_elements(s->'rounds')
              where value->>'revision_id'=prior_submission->>'id';
            task_key:='workflow:work:'||p.id::text||':'||(cfg->>'id')||':'||(sub->>'id');
            cursor_key:=(sub->>'submitted_at')||':'||lpad(idx::text,3,'0')||':'||lpad(sub->>'revision',6,'0')||':'||task_key;
            item:=common||jsonb_build_object('task_key',task_key,'cursor_key',cursor_key,'kind','work',
              'responsibility_actor_id',m.user_id,'queue_at',sub->'queue_at',
              'original_due_on',original_due,'revised_due_on',case when current_due is distinct from original_due then current_due end,
              'submission_id',sub->'id','revision',sub->'revision','completed_at',sub->'submitted_at',
              'previous_submission_id',prior_submission->'id','previous_round_id',prior_round->'id',
              'due_on',current_due,'available_at',sub->'queue_at');
            rows:=rows||jsonb_build_array(item);
          end loop;
        end if;
        for rd in select value from jsonb_array_elements(s->'rounds') loop
          for sl in select value from jsonb_array_elements(rd->'slots')
            where value->>'status' in ('approved','rejected') and value->>'reviewer_id'=m.user_id::text loop
            select value->'revision' into revision_value from jsonb_array_elements(s->'submissions')
              where value->>'id'=rd->>'revision_id';
            original_due:=rd->'baseline_due_on'; current_due:=rd->'due_on';
            select value into prior_submission from jsonb_array_elements(s->'submissions')
              where (value->>'revision')::integer=(revision_value#>>'{}')::integer-1;
            select value into prior_round from jsonb_array_elements(s->'rounds')
              where value->>'revision_id'=prior_submission->>'id';
            task_key:='workflow:review:'||(rd->>'id')||':'||(sl->>'id');
            cursor_key:=(sl->>'decision_at')||':'||lpad(idx::text,3,'0')||':'||lpad(coalesce(revision_value#>>'{}','0'),6,'0')||':'||task_key;
            item:=common||jsonb_build_object('task_key',task_key,'cursor_key',cursor_key,'kind','review',
              'responsibility_actor_id',m.user_id,'queue_at',coalesce(sl->'replaced_at',rd->'opened_at'),
              'original_due_on',original_due,'revised_due_on',case when current_due is distinct from original_due then current_due end,
              'submission_id',rd->'revision_id','revision',revision_value,'round_id',rd->'id','slot_id',sl->'id',
              'previous_submission_id',prior_submission->'id','previous_round_id',prior_round->'id',
              'completed_at',sl->'decision_at','review_decision',case when sl->>'status'='rejected' then 'return' else 'approve' end,
              'due_on',current_due,'available_at',coalesce(sl->'replaced_at',rd->'opened_at'));
            rows:=rows||jsonb_build_array(item);
          end loop;
        end loop;
      end if;
      if jsonb_array_length(rows)>10000 then perform uat_private.wf_invalid('task_page','Production task history is too large'); end if;
    end loop;
  end loop;
  select coalesce(jsonb_agg(value-'cursor_key' order by value->>'cursor_key'),'[]') into selected
    from jsonb_array_elements(rows);
  return selected;
end $$;
revoke all on function uat_private.wf_tasks_v2_projects(public.uat_members,text,uuid[])
  from public,anon,authenticated,service_role;

alter function public.uat_workflow_list(uuid,integer) rename to uat_workflow_list_pre_video_tasks_v2;

create function public.uat_workflow_list(after_project uuid default null,page_size integer default 50)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); result jsonb; project_ids uuid[];
  active_tasks jsonb; completed_tasks jsonb;
begin
  result:=public.uat_workflow_list_pre_video_tasks_v2(after_project,page_size);
  select coalesce(array_agg((value->>'id')::uuid),'{}') into project_ids
    from jsonb_array_elements(result->'projects');
  active_tasks:=uat_private.wf_tasks_v2_projects(m,'active',project_ids);
  completed_tasks:=uat_private.wf_tasks_v2_projects(m,'completed',project_ids);
  return result||jsonb_build_object('production_tasks_v2',jsonb_build_object(
    'contract_version','production_tasks_v2','active',active_tasks,'completed',completed_tasks));
end $$;
revoke all on function public.uat_workflow_list(uuid,integer),
  public.uat_workflow_list_pre_video_tasks_v2(uuid,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.uat_workflow_list(uuid,integer) to authenticated;



-- Production release: preserve installed receipts 2-44 and admit this append-only phase.
alter table uat_private.production_release_phase
  drop constraint production_release_phase_phase_order_check,
  add constraint production_release_phase_phase_order_check check (phase_order between 2 and 45);


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (45,'e3246d15b3139fb37e5a5c7cbf6d6c791d6e4e3eaaddfecb01a8466ed44573ea','supabase/migrations/20261202090000_production_line_042.sql','238f3e36843ac30638ef4baed5104796123c56dddaba46181c1e7879ebbe315e');
commit;
