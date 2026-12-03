-- REVIEW CANDIDATE ONLY; add verified append-only ledger receipt.
begin;
-- REVIEW CANDIDATE ONLY. Never auto-install or activate the Planner engine.
-- Derived from 041 repository source; hosted function, owner, ACL, history,
-- receiver and release order require separate readback and approval.
set local lock_timeout='5s';
set local statement_timeout='30s';
lock table uat_private.workflow_project in share row exclusive mode;
do $patch$
declare
  target oid:=to_regprocedure('public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)');
  definition text; old_owner oid; old_acl aclitem[]; needle text; replacement text;
begin
  if target is null or not exists (
    select from pg_proc p join pg_language l on l.oid=p.prolang
    where p.oid=target and p.prosecdef and l.lanname='plpgsql'
      and p.prorettype='pg_catalog.jsonb'::regtype
      -- Observed hosted prosrc: recheck the complete definition before apply.
      and md5(p.prosrc)='9e5cb1754bc1f407bf9e20466564a68e'
  ) then raise exception 'phase041_command_source_mismatch'; end if;
  select pg_get_functiondef(target),proowner,proacl into strict definition,old_owner,old_acl
    from pg_proc where oid=target;

  needle:=$old$  retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));$old$;
  replacement:=$new$  -- No API or runtime setting can activate this review-only gate.
  if action in ('launch_parallel','resolve_parallel') or (action in ('create','save_draft') and payload#>>'{config,workflow_kind}'='planner_parallel_v1') then
    perform uat_private.wf_forbidden();
  end if;
  retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'phase041_command_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);

  needle:=$old$    if retry then return public.uat_workflow_detail(target_project); end if;$old$;
  replacement:=$new$    if existing and (p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1') then
      perform uat_private.wf_forbidden();
    end if;
    if retry then return public.uat_workflow_detail(target_project); end if;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'phase041_command_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);

  needle:=$old$  if not existing or not uat_private.wf_access(p,m) then perform uat_private.wf_forbidden(); end if;$old$;
  replacement:=$new$  if not existing or not uat_private.wf_access(p,m) then perform uat_private.wf_forbidden(); end if;
  if p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1' then
    perform uat_private.wf_forbidden();
  end if;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'phase041_command_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  execute definition;
  if not exists (select from pg_proc p where p.oid=target and p.proowner=old_owner and p.proacl is not distinct from old_acl) then
    raise exception 'phase041_command_acl_changed';
  end if;
end $patch$;

-- REVIEW CANDIDATE ONLY, NOT FOR APPLY.
-- Requires independent target reread, observed baseline, HR pairing, T guards,
-- atomic launch, task projection, scoped authority, rollback and browser proof.
-- Frozen donor 58e0cd3e9954f5d94549568f14fd7a1586b1d77f. No API grant or activation.
set local lock_timeout='5s';
lock table uat_private.workflow_project in share row exclusive mode;
create temporary table parallel_engine_function_acl(oid oid,owner oid,acl aclitem[]) on commit drop;
do $guard$ begin
  if not exists(select from pg_proc where oid=to_regprocedure('public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)') and md5(prosrc)='2930f7b46a549204f12471af56b44947') then raise exception 'parallel_exact_closed_gate_required'; end if;
  if to_regclass('uat_private.parallel_launch_resolution') is not null then raise exception 'parallel_resolution_exists'; end if;
  if to_regprocedure('uat_private.wf_final_parallel_errors(jsonb)') is not null then raise exception 'parallel_validator_exists'; end if;
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_draft_errors(jsonb)') and md5(prosrc)='c0fd4f2195220bcdb0a988f7fd9e524b') then raise exception 'hosted_wf_draft_errors_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_draft_errors(jsonb)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_preview(jsonb,boolean)') and md5(prosrc)='83f5031057b630527b7d91e28f04e3d5') then raise exception 'hosted_wf_preview_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_preview(jsonb,boolean)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_start(uat_private.workflow_project,public.uat_members)') and md5(prosrc)='06580383739132fceed7c328bf5a4a00') then raise exception 'hosted_wf_start_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_start(uat_private.workflow_project,public.uat_members)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_submit(uat_private.workflow_project,public.uat_members,jsonb)') and md5(prosrc)='b0e70bc42c706b90612a8195d7098729') then raise exception 'hosted_wf_submit_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_submit(uat_private.workflow_project,public.uat_members,jsonb)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_review(uat_private.workflow_project,public.uat_members,text,jsonb)') and md5(prosrc)='d68b7e15768626f650133e61c8878703') then raise exception 'hosted_wf_review_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_review(uat_private.workflow_project,public.uat_members,text,jsonb)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_graph_unlock(uat_private.workflow_project,public.uat_members,uuid)') and md5(prosrc)='5c94bffedc7436de3424d9eca652d31a') then raise exception 'hosted_wf_graph_unlock_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_graph_unlock(uat_private.workflow_project,public.uat_members,uuid)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_tasks_v2_projects(public.uat_members,text,uuid[])') and md5(prosrc)='05693b0a701bcf64045f61d98741bfc0') then raise exception 'hosted_wf_tasks_v2_projects_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_tasks_v2_projects(public.uat_members,text,uuid[])');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_review_pre_video_phase1(uat_private.workflow_project,public.uat_members,text,jsonb)') and md5(prosrc)='607d0d1432e79cec657614d88f3a05d3') then raise exception 'hosted_time_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_review_pre_video_phase1(uat_private.workflow_project,public.uat_members,text,jsonb)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_extension(uat_private.workflow_project,public.uat_members,text,jsonb)') and md5(prosrc)='238ebe90000998c97949f5c4974ba42d') then raise exception 'hosted_time_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_extension(uat_private.workflow_project,public.uat_members,text,jsonb)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_draft_scope(uat_private.workflow_project,uuid,uuid)') and md5(prosrc)='c828e084913faf616872ebfca43bf1ba') then raise exception 'hosted_time_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_draft_scope(uat_private.workflow_project,uuid,uuid)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_upload(uat_private.workflow_project,uuid,uuid,public.uat_members)') and md5(prosrc)='259b0fbd85cbbf332dd1a35e76cf6658') then raise exception 'hosted_time_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_upload(uat_private.workflow_project,uuid,uuid,public.uat_members)');
  if not exists(select from pg_proc where oid=to_regprocedure('uat_private.wf_artifact_visible(uat_private.workflow_artifact,uat_private.workflow_project,public.uat_members)') and md5(prosrc)='0d85307872b50f04becf1ce91534f225') then raise exception 'hosted_time_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('uat_private.wf_artifact_visible(uat_private.workflow_artifact,uat_private.workflow_project,public.uat_members)');
  if not exists(select from pg_proc where oid=to_regprocedure('public.uat_workflow_detail(uuid)') and md5(prosrc)='450cf89893138eab3617db3d97586c95') then raise exception 'hosted_time_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('public.uat_workflow_detail(uuid)');
  if not exists(select from pg_proc where oid=to_regprocedure('public.uat_workflow_list_pre_video_tasks_v2(uuid,integer)') and md5(prosrc)='af92679c3cbc396fd88111446af31bca') then raise exception 'hosted_time_source_mismatch'; end if;
  insert into pg_temp.parallel_engine_function_acl select oid,proowner,proacl from pg_proc where oid=to_regprocedure('public.uat_workflow_list_pre_video_tasks_v2(uuid,integer)');
end $guard$;
-- Internal fence: no application role can read or mutate cancellation records.
create table uat_private.parallel_launch_resolution (
  actor_id uuid not null, request_id uuid not null, project_id uuid not null,
  outcome text not null check(outcome in ('sealed','committed')),
  primary key(actor_id,request_id)
);
alter table uat_private.parallel_launch_resolution enable row level security;
revoke all on uat_private.parallel_launch_resolution from public,anon,authenticated,service_role;
-- Reject unexpected default grants in this transaction, while the table and
-- function changes can still be rolled back together.
do $resolution_authority$
begin
  if not exists(select 1 from pg_class c where c.oid='uat_private.parallel_launch_resolution'::regclass
    and c.relowner='postgres'::regrole and c.relrowsecurity
    and not exists(select 1 from pg_policy p where p.polrelid=c.oid)
    and not exists(select 1 from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where a.grantee<>c.relowner)
    and not exists(select 1 from (values ('anon'),('authenticated'),('service_role')) r(role_name)
      cross join (values ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER')) p(priv)
      where has_table_privilege(r.role_name,c.oid,p.priv))) then
    raise exception 'parallel_resolution_authority_mismatch';
  end if;
end $resolution_authority$;
create function uat_private.wf_final_parallel_errors(c jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare keys text[]; stage jsonb; lane text; plot_id jsonb; filming_id jsonb;
  expected jsonb; slots int; lead uuid; reviewer uuid; stages jsonb:=c->'stages'; idx int:=0;
begin
  if c->>'stage_flow' is distinct from 'dependencies' or
     c ?| array['template_source','required_window_days','short_window_resolution'] then
    return uat_private.wf_error('stage_flow','Select the supported Planner launch stages');
  end if;
  select array_agg(s.value->>'stage_type' order by s.n) into keys
    from jsonb_array_elements(stages) with ordinality s(value,n);
  if keys is distinct from array['graphic'] and keys is distinct from array['plot','filming','editing'] and
     keys is distinct from array['plot','graphic','filming','editing'] then
    return uat_private.wf_error('stages','Select the supported Planner launch stages');
  end if;
  for stage in select value from jsonb_array_elements(stages) loop
    lane:=stage->>'stage_type';
    slots:=jsonb_array_length(stage->'reviewers');
    if lane<>'filming' then
      if slots is distinct from 1 then
        return uat_private.wf_error('stages.'||idx||'.reviewers','Select the same single review lead for each reviewed stage');
      end if;
      reviewer:=uat_private.wf_uuid(stage->'reviewers'->0->>'reviewer_id');
      if reviewer is null or (lead is not null and reviewer is distinct from lead) then
        return uat_private.wf_error('stages.'||idx||'.reviewers','Select the same single review lead for each reviewed stage');
      end if;
      if reviewer=uat_private.wf_uuid(stage->>'assignee_id') then
        return uat_private.wf_error('stages.'||idx||'.reviewers','Select a review lead other than each assignee');
      end if;
      lead:=reviewer;
    end if;
    if lane='plot' then plot_id:=stage->'id'; end if;
    if lane='filming' then filming_id:=stage->'id'; end if;
    expected:=case lane when 'filming' then jsonb_build_array(plot_id)
                       when 'editing' then jsonb_build_array(filming_id)
                       else '[]'::jsonb end;
    if stage->'depends_on' is distinct from expected or
       stage->>'completion_mode' is distinct from (case when lane='filming' then 'submit' else 'review' end) or
       (lane='filming' and slots<>0) or (lane<>'filming' and slots=0) or
       coalesce(stage->'review_video','null'::jsonb) not in ('false'::jsonb,'null'::jsonb) then
      return uat_private.wf_error('stages.'||idx,'Select the supported Planner launch stages');
    end if;
    idx:=idx+1;
  end loop;
  return '[]'::jsonb;
end $$;
create or replace function uat_private.wf_draft_errors(c jsonb) returns jsonb language plpgsql immutable set search_path='' as $$
declare e jsonb:='[]'; s jsonb; r jsonb; i int:=0; j int; field text; k text; ids text[]:='{}'; slots text[]:='{}'; deps jsonb; dep text;
begin
  if jsonb_typeof(c) is distinct from 'object' or octet_length(c::text)>262144 then return uat_private.wf_error('config','Supply a configuration under 256 KiB'); end if;
  if jsonb_typeof(c->'title') is distinct from 'string' or coalesce(length(uat_private.wf_text(c->'title')),0) not between 1 and 240 then e:=e||uat_private.wf_error('title','Enter a title of 1–240 characters'); end if;
  foreach k in array array['brief','starts_on','delivery_on'] loop
    if c ? k and jsonb_typeof(c->k) not in ('null','string') then e:=e||uat_private.wf_error(k,'Enter text or leave this field empty'); end if;
  end loop;
  if c ? 'stage_flow' and coalesce(c->>'stage_flow','') not in ('linear','dependencies') then return e||uat_private.wf_error('stage_flow','Choose a known workflow mode'); end if;
  if jsonb_typeof(c->'stages') is distinct from 'array' then return e||uat_private.wf_error('stages','Supply an ordered list of stages'); end if;
  if jsonb_array_length(c->'stages')>20 then return e||uat_private.wf_error('stages','Use up to 20 stages'); end if;
  for s in select * from jsonb_array_elements(c->'stages') loop
    field:='stages.'||i; i:=i+1;
    if uat_private.wf_uuid(s->>'id') is null or s->>'id'=any(ids) then e:=e||uat_private.wf_error(field||'.id','Use a unique stage UUID'); end if;
    if c->>'stage_flow'='dependencies' then
      deps:=s->'depends_on';
      if jsonb_typeof(deps) is distinct from 'array' then
        e:=e||uat_private.wf_error(field||'.depends_on','Choose a dependency list');
      elsif (i=1 and deps<>'[]') or (i>1 and ((deps='[]' and c->>'workflow_kind' is distinct from 'planner_parallel_v1') or jsonb_array_length(deps)>19)) then
        e:=e||uat_private.wf_error(field||'.depends_on','Only the first stage may have no dependency');
      else
        if (select count(*)<>count(distinct value) from jsonb_array_elements(deps)) then
          e:=e||uat_private.wf_error(field||'.depends_on','Choose unique dependencies');
        end if;
        for dep in select value from jsonb_array_elements_text(deps) loop
          if not coalesce(dep=any(ids),false) then
            e:=e||uat_private.wf_error(field||'.depends_on','Select only preceding stages');
          end if;
        end loop;
      end if;
    end if;
    ids:=array_append(ids,s->>'id');
    foreach k in array array['title','brief','deliverable','submission_kind','work_due','review_due','assignee_id'] loop
      if s ? k and jsonb_typeof(s->k) not in ('null','string') then e:=e||uat_private.wf_error(field||'.'||k,'Enter text or leave this field empty'); end if;
    end loop;
    if nullif(s->>'assignee_id','') is not null and uat_private.wf_uuid(s->>'assignee_id') is null then e:=e||uat_private.wf_error(field||'.assignee_id','Select a person UUID'); end if;
    foreach k in array array['manual_work_due','manual_review_due'] loop
      if s ? k and jsonb_typeof(s->k)<>'boolean' then e:=e||uat_private.wf_error(field||'.'||k,'Use a boolean override flag'); end if;
    end loop;
    foreach k in array array['work_weight','review_weight','min_work_days','min_review_days'] loop
      if s ? k and jsonb_typeof(s->k) not in ('null','number') then e:=e||uat_private.wf_error(field||'.'||k,'Enter a numeric interval'); end if;
    end loop;
    if jsonb_typeof(s->'reviewers') is distinct from 'array' then e:=e||uat_private.wf_error(field||'.reviewers','Supply a reviewer list'); continue; end if;
    if jsonb_array_length(s->'reviewers')>8 then e:=e||uat_private.wf_error(field||'.reviewers','Use up to eight reviewer slots'); continue; end if;
    j:=0;
    for r in select * from jsonb_array_elements(s->'reviewers') loop
      if uat_private.wf_uuid(r->>'id') is null or r->>'id'=any(slots) then e:=e||uat_private.wf_error(field||'.reviewers.'||j||'.id','Use a unique review slot UUID'); end if;
      foreach k in array array['reviewer_id','backup_id'] loop
        if nullif(r->>k,'') is not null and uat_private.wf_uuid(r->>k) is null then e:=e||uat_private.wf_error(field||'.reviewers.'||j||'.'||k,'Select a person UUID'); end if;
      end loop;
      slots:=array_append(slots,r->>'id'); j:=j+1;
    end loop;
  end loop;
  if e='[]' and c->>'workflow_kind'='planner_parallel_v1' then
    e:=e||uat_private.wf_final_parallel_errors(c);
  end if;
  return e;
end $$;
create or replace function uat_private.wf_preview(c jsonb,check_people boolean default true) returns jsonb
language plpgsql stable set search_path='' as $$
declare errors jsonb; suggestions jsonb:='[]'; stage jsonb; slot jsonb; suggestion jsonb;
  total numeric:=0; cumulative numeric:=0; wt numeric; minimum_days numeric; offset_days int;
  first_day date:=uat_private.wf_date(c->>'starts_on'); last_day date:=uat_private.wf_date(c->>'delivery_on');
  window_days int; previous date:=first_day; prev_offset int:=0; effective_offset int;
  actual date; suggested date; kind text; field text; i int:=0; j int; policy_errors jsonb;
  required_days int; warning jsonb:=null;
begin
  if coalesce(c->>'workflow_kind','') not in ('video_phase1','planner_parallel_v1') then
    return uat_private.wf_preview_pre_video_phase1(c,check_people);
  end if;
  errors:=uat_private.wf_draft_errors(c);
  if c->>'workflow_kind'='video_phase1' then errors:=errors||uat_private.wf_video_pattern_errors(c); end if;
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
create or replace function uat_private.wf_start(p uat_private.workflow_project,m public.uat_members)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare preview jsonb; stage jsonb; suggestion jsonb; kind text; i int:=0;
  now_at timestamptz:=statement_timestamp(); scheduled_at timestamptz; queue_at timestamptz; resolution jsonb; root boolean; parallel boolean:=p.config->>'workflow_kind'='planner_parallel_v1';
begin
  if coalesce(p.config->>'workflow_kind','') not in ('video_phase1','planner_parallel_v1') then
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
    root:=i=0 or (parallel and stage->'depends_on'='[]'::jsonb);
    p.runtime:=jsonb_insert(p.runtime,'{stages,-1}',jsonb_build_object(
      'id',stage->'id','status',case when root then 'assigned' else 'waiting' end,
      'available_at',case when root then queue_at end,'queue_created_at',case when root then now_at end,
      'submissions','[]'::jsonb,'rounds','[]'::jsonb,'approved_revision_id',null,'approved_at',null),true);
    i:=i+1;
  end loop;
  p.status:='active'; p.started_at:=now_at; p.plan:=p.config; p.baseline:=p.config; p.schedule_version:=1;
  perform uat_private.wf_event(p.id,m,'started',jsonb_build_object('baseline',p.baseline,
    'scheduled_start_at',scheduled_at,'queue_at',queue_at));
  i:=0;
  for stage in select value from jsonb_array_elements(p.plan->'stages') loop
    if i=0 or (parallel and stage->'depends_on'='[]'::jsonb) then
      perform uat_private.wf_event(p.id,m,'assigned',jsonb_build_object(
        'stage_id',stage->'id','stage_type',stage->'stage_type',
        'assignee_id',stage->'assignee_id','due_on',stage->'work_due',
        'available_at',queue_at,'queue_at',queue_at));
    end if;
    i:=i+1;
  end loop;
  return p;
end $$;
create or replace function uat_private.wf_submit(p uat_private.workflow_project,m public.uat_members,input jsonb)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare idx int:=(p.runtime->>'current_index')::int; available_at timestamptz;
  s jsonb:=p.runtime->'stages'->idx; cfg jsonb:=p.plan->'stages'->idx;
  ids jsonb:=coalesce(input->'artifact_ids','[]'); sub jsonb; rd jsonb; slots jsonb;
  rid uuid:=gen_random_uuid(); round_id uuid; info jsonb; x jsonb; i int:=0;
  now_at timestamptz:=statement_timestamp(); next_cfg jsonb; next_stage jsonb;
begin
  available_at:=(s->>'available_at')::timestamptz;
  if (available_at is null and p.plan->>'workflow_kind'='planner_parallel_v1') or (available_at is not null and statement_timestamp()<available_at) then perform uat_private.wf_conflict(); end if;
  if coalesce(p.plan->>'workflow_kind','') not in ('video_phase1','planner_parallel_v1') then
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
    -- Parallel launch fixes filming immediately before its unique editing stage.
    -- The validated dependency makes this next step specific to the filming lane.
    next_cfg:=p.plan->'stages'->(idx+1);
    if p.plan->>'workflow_kind'='planner_parallel_v1' and
      (next_cfg->>'stage_type' is distinct from 'editing' or
       next_cfg->'depends_on' is distinct from jsonb_build_array(s->'id') or
       p.runtime->'stages'->(idx+1)->>'status' is distinct from 'waiting') then
      perform uat_private.wf_conflict();
    end if;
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
create or replace function uat_private.wf_review(p uat_private.workflow_project,m public.uat_members,operation text,input jsonb)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare prior_index int:=(p.runtime->>'current_index')::int; next_index int; next_stage jsonb;
begin
  if p.plan->>'workflow_kind'='planner_parallel_v1' and operation='replace_reviewer' then
    perform uat_private.wf_forbidden();
  end if;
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
create or replace function uat_private.wf_graph_unlock(p uat_private.workflow_project,m public.uat_members,approved_stage uuid)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare r record; now_at timestamptz:=statement_timestamp(); approved_ids jsonb; tail jsonb;
begin
 select coalesce(jsonb_agg(stage->'id'),'[]') into approved_ids
 from jsonb_array_elements(p.runtime->'stages') x(stage) where stage->>'status'='approved' or
   (p.plan->>'workflow_kind'='planner_parallel_v1' and stage->>'status'='completed');
 for r in select c.stage,(c.n-1)::int as idx from jsonb_array_elements(p.plan->'stages') with ordinality c(stage,n)
 where p.runtime->'stages'->((c.n-1)::int)->>'status'='waiting' and approved_ids @> (c.stage->'depends_on')
 loop
   p.runtime:=jsonb_set(p.runtime,array['stages',r.idx::text],
      (p.runtime->'stages'->r.idx)||jsonb_build_object('status','assigned','available_at',now_at));
   perform uat_private.wf_event(p.id,m,'handoff',jsonb_build_object('stage_id',approved_stage,
     'next_stage_id',r.stage->'id','assignee_id',r.stage->'assignee_id','due_on',r.stage->'work_due',
     'depends_on',r.stage->'depends_on'));
 end loop;
 if not exists(select from jsonb_array_elements(p.runtime->'stages') x(stage) where stage->>'status'<>'approved' and
   not (coalesce(p.plan->>'workflow_kind','')='planner_parallel_v1' and stage->>'status'='completed')) then
   tail:=p.runtime->'stages'->-1;
   p.status:='closed';
   if p.plan->>'workflow_kind'='planner_parallel_v1' then
     select max((stage->'submissions'->-1->>'submitted_at')::timestamptz) into p.delivered_at
     from jsonb_array_elements(p.runtime->'stages') x(stage);
   else
     p.delivered_at:=(tail->'submissions'->-1->>'submitted_at')::timestamptz;
   end if;
   p.closed_at:=now_at;
   perform uat_private.wf_event(p.id,m,'closed',jsonb_build_object('stage_id',approved_stage,
     'delivered_at',p.delivered_at,'closed_at',now_at));
 end if;
 return p;
end $$;
create or replace function uat_private.wf_tasks_v2_projects(m public.uat_members,task_view text,project_ids uuid[])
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
    if coalesce(p.plan->>'workflow_kind','') not in ('video_phase1','planner_parallel_v1') then continue; end if;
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
           coalesce((s->>'available_at')::timestamptz<=statement_timestamp(),p.plan->>'workflow_kind' is distinct from 'planner_parallel_v1') then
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
revoke all on function uat_private.wf_final_parallel_errors(jsonb) from public,anon,authenticated,service_role;

do $time$
declare definition text; needle text; replacement text;
begin
  select pg_get_functiondef('uat_private.wf_review_pre_video_phase1(uat_private.workflow_project,public.uat_members,text,jsonb)'::regprocedure) into definition;
  needle:=$old$begin
  if s->>'status'<>'review' or rd->>'id' is distinct from input->>'round_id'$old$;
  replacement:=$new$begin
  if p.plan->>'workflow_kind'='planner_parallel_v1' and reason is not null then reason:=input->>'reason'; end if;
  if s->>'status'<>'review' or rd->>'id' is distinct from input->>'round_id'$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_review_reason_anchor_mismatch'; end if;
  execute replace(definition,needle,replacement);

  select pg_get_functiondef('uat_private.wf_extension(uat_private.workflow_project,public.uat_members,text,jsonb)'::regprocedure) into definition;
  needle:=$old$coalesce(p.plan->>'workflow_kind','')='video_phase1' and operation='request_extension'$old$;
  replacement:=$new$coalesce(p.plan->>'workflow_kind','') in ('video_phase1','planner_parallel_v1') and operation='request_extension'$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_extension_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  needle:=$old$if available_at is not null and statement_timestamp()<available_at then perform uat_private.wf_conflict(); end if;$old$;
  replacement:=$new$if (available_at is null and p.plan->>'workflow_kind'='planner_parallel_v1') or (available_at is not null and statement_timestamp()<available_at) then perform uat_private.wf_conflict(); end if;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_extension_time_anchor_mismatch'; end if;
  execute replace(definition,needle,replacement);

  select pg_get_functiondef('uat_private.wf_draft_scope(uat_private.workflow_project,uuid,uuid)'::regprocedure) into definition;
  needle:=$old$    and p.plan->'stages'->((y.n-1)::int)->>'submission_kind'='text'$old$;
  replacement:=$new$    and p.plan->'stages'->((y.n-1)::int)->>'submission_kind'='text'
    and (p.plan->>'workflow_kind' is distinct from 'planner_parallel_v1' or
      coalesce((y.s->>'available_at')::timestamptz<=statement_timestamp(),false))$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_draft_anchor_mismatch'; end if;
  execute replace(definition,needle,replacement);

  select pg_get_functiondef('uat_private.wf_upload(uat_private.workflow_project,uuid,uuid,public.uat_members)'::regprocedure) into definition;
  needle:=$old$and p.plan->'stages'->((y.n-1)::int)->>'assignee_id'=m.user_id::text),false)$old$;
  replacement:=$new$and p.plan->'stages'->((y.n-1)::int)->>'assignee_id'=m.user_id::text
      and (p.plan->>'workflow_kind' is distinct from 'planner_parallel_v1' or
        coalesce((y.s->>'available_at')::timestamptz<=statement_timestamp(),false))),false)$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 or position(' IMMUTABLE' in definition)=0 then raise exception 'parallel_upload_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  execute replace(definition,' IMMUTABLE',' STABLE');

  select pg_get_functiondef('uat_private.wf_artifact_visible(uat_private.workflow_artifact,uat_private.workflow_project,public.uat_members)'::regprocedure) into definition;
  needle:=$old$  a.owner_id=m.user_id or uat_private.wf_plans(p,m) or (a.submitted and a.uploaded and ($old$;
  replacement:=$new$  (a.owner_id=m.user_id and (p.plan->>'workflow_kind' is distinct from 'planner_parallel_v1' or exists(
    select from jsonb_array_elements(p.runtime->'stages') owned where owned->>'id'=a.stage_id::text
      and coalesce((owned->>'available_at')::timestamptz<=statement_timestamp(),false))))
    or uat_private.wf_plans(p,m) or (a.submitted and a.uploaded and ($new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 or position(' IMMUTABLE' in definition)=0 then raise exception 'parallel_artifact_owner_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  needle:=$old$          where p.runtime->'stages'->((c.n-1)::int)->>'status' in ('assigned','review','approved')$old$;
  replacement:=$new$          where p.runtime->'stages'->((c.n-1)::int)->>'status' in ('assigned','review','approved')
            and (p.plan->>'workflow_kind' is distinct from 'planner_parallel_v1' or
              coalesce((p.runtime->'stages'->((c.n-1)::int)->>'available_at')::timestamptz<=statement_timestamp(),false))$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_artifact_input_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  execute replace(definition,' IMMUTABLE',' STABLE');

  select pg_get_functiondef('public.uat_workflow_list_pre_video_tasks_v2(uuid,integer)'::regprocedure) into definition;
  needle:=$old$coalesce((s->>'available_at')::timestamptz<=statement_timestamp(),true)$old$;
  replacement:=$new$coalesce((s->>'available_at')::timestamptz<=statement_timestamp(),p.plan->>'workflow_kind' is distinct from 'planner_parallel_v1')$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_list_anchor_mismatch'; end if;
  execute replace(definition,needle,replacement);

  select pg_get_functiondef('public.uat_workflow_detail(uuid)'::regprocedure) into definition;
  needle:=$old$declare result jsonb; idx int; available_at timestamptz;$old$;
  replacement:=$new$declare result jsonb; idx int; available_at timestamptz; stage jsonb;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_detail_declare_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  needle:=$old$  return result;$old$;
  replacement:=$new$  if result#>>'{plan,workflow_kind}'='planner_parallel_v1' and result->>'status'='active' then
    idx:=(result#>>'{runtime,current_index}')::integer;
    for stage in select value from jsonb_array_elements(result#>'{runtime,stages}') loop
      if stage->>'status'='assigned' and
         not coalesce((stage->>'available_at')::timestamptz<=statement_timestamp(),false) then
        if stage->>'id'=result#>>array['runtime','stages',idx::text,'id'] then
          result:=jsonb_set(result,'{capabilities,submit}','false'::jsonb);
          result:=jsonb_set(result,'{capabilities,extend}','false'::jsonb);
        end if;
        if result->'stage_capabilities' ? (stage->>'id') then
          result:=jsonb_set(result,array['stage_capabilities',stage->>'id','submit'],'false'::jsonb,false);
        end if;
      end if;
    end loop;
  end if;
  return result;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_detail_return_mismatch'; end if;
  execute replace(definition,needle,replacement);
end $time$;

do $action$
declare target oid:='public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure;
  definition text; old_owner oid; old_acl aclitem[]; needle text; replacement text;
begin
  select pg_get_functiondef(target),proowner,proacl into strict definition,old_owner,old_acl from pg_proc where oid=target;
  needle:=$old$  retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));$old$;
  replacement:=$new$  if action in ('launch_parallel','resolve_parallel') then
    if uat_private.wf_can_plan(m) is not true then perform uat_private.wf_forbidden(); end if;
    if uat_private.wf_uuid(payload->>'expected_actor_id') is distinct from m.user_id then
      perform uat_private.wf_forbidden();
    end if;
    if current_setting('transaction_isolation') is distinct from 'read committed' then
      raise exception 'parallel_recovery_isolation_required';
    end if;
    if request_id is null or expected_version<>0 then perform uat_private.wf_invalid('payload','Select the supported Planner launch stages'); end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('parallel-launch:'||m.user_id::text||':'||request_id::text,0));
    -- A competing transaction may have held this lock while access changed.
    -- Resolve the caller again after the wait rather than using its old row.
    m:=uat_private.require_planner_tab('w');
    if uat_private.wf_can_plan(m) is not true or uat_private.wf_uuid(payload->>'expected_actor_id') is distinct from m.user_id then
      perform uat_private.wf_forbidden();
    end if;
    if action='resolve_parallel' then
      if payload-array['expected_actor_id']<>'{}'::jsonb then perform uat_private.wf_invalid('payload','Invalid recovery request'); end if;
      select jsonb_build_object('project_id',c.project_id,'outcome',c.outcome) into info
        from uat_private.parallel_launch_resolution c where c.actor_id=m.user_id and c.request_id=$5;
      if found then
        if uat_private.wf_uuid(info->>'project_id') is distinct from target_project then perform uat_private.wf_conflict(); end if;
        if info->>'outcome'='sealed' then
          return jsonb_build_object('outcome','sealed','request_id',request_id,'project_id',target_project);
        end if;
        select r.settings_result into info from uat_private.workflow_receipt r where r.actor_id=m.user_id and r.request_id=$5;
        if not found or info is distinct from jsonb_build_object('operation','launch_parallel','project_id',target_project) then perform uat_private.wf_conflict(); end if;
        select * into p from uat_private.workflow_project where id=target_project;
        if not found or uat_private.wf_access(p,m) is not true or p.status is null or p.status not in ('active','closed') then perform uat_private.wf_forbidden(); end if;
        return jsonb_build_object('outcome','committed','request_id',request_id,'project_id',target_project);
      end if;
      if exists(select 1 from uat_private.workflow_receipt r where r.actor_id=m.user_id and r.request_id=$5) then perform uat_private.wf_conflict(); end if;
      insert into uat_private.parallel_launch_resolution(actor_id,request_id,project_id,outcome)
        values(m.user_id,request_id,target_project,'sealed');
      return jsonb_build_object('outcome','sealed','request_id',request_id,'project_id',target_project);
    end if;
    if exists(select 1 from uat_private.parallel_launch_resolution c where c.actor_id=m.user_id and c.request_id=$5
      and (c.project_id is distinct from target_project or c.outcome='sealed')) then
      perform uat_private.wf_conflict();
    end if;
    if request_id is null or expected_version<>0 or payload-array['config','expected_actor_id']<>'{}'::jsonb or
       jsonb_typeof(payload->'config') is distinct from 'object' or
       payload#>>'{config,workflow_kind}' is distinct from 'planner_parallel_v1' then
      perform uat_private.wf_invalid('payload','Select the supported Planner launch stages');
    end if;
    begin
      retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));
      if not retry then
        select * into p from uat_private.workflow_project where id=target_project for update;
        if found then perform uat_private.wf_conflict(); end if;
        planner:=m.user_id;
        if not uat_private.wf_eligible(planner::text,true) then perform uat_private.wf_invalid('planner_id','Select an active planner'); end if;
        select d.policy into policy from uat_private.workflow_defaults d;
        c:=uat_private.wf_draft(payload->'config',policy,m);
        insert into uat_private.workflow_project(id,planner_id,config,version)
          values(target_project,planner,c,1) on conflict do nothing returning * into p;
        if not found then perform uat_private.wf_conflict(); end if;
        perform uat_private.wf_event(target_project,m,'created',jsonb_build_object('planner_id',planner,'title',c->'title'));
        if not uat_private.wf_plans(p,m) then perform uat_private.wf_forbidden(); end if;
        p:=uat_private.wf_start(p,m);
        if p.plan->>'stage_flow'='dependencies' and p.status='active' then
          p.runtime:=jsonb_set(p.runtime,'{current_index}',to_jsonb(uat_private.wf_graph_primary(p)));
        end if;
        update uat_private.workflow_project set config=p.config,plan=p.plan,baseline=p.baseline,runtime=p.runtime,status=p.status,
          version=p.version+1,schedule_version=p.schedule_version,started_at=p.started_at,delivered_at=p.delivered_at,closed_at=p.closed_at where id=p.id;
        update uat_private.workflow_receipt r set settings_result=jsonb_build_object('operation','launch_parallel','project_id',target_project)
          where r.actor_id=m.user_id and r.request_id=$5 and r.settings_result is null;
        if not found then perform uat_private.wf_conflict(); end if;
        insert into uat_private.parallel_launch_resolution(actor_id,request_id,project_id,outcome)
          values(m.user_id,request_id,target_project,'committed');
        return uat_private.wf_command_detail(target_project,input_bytes);
      end if;
    exception when invalid_parameter_value then
      -- The exception block rolls back the launch and its native receipt.
      -- Keep the outer actor/request advisory lock and commit a durable fence
      -- before reporting a terminal validation rejection to the browser.
      insert into uat_private.parallel_launch_resolution(actor_id,request_id,project_id,outcome)
        values(m.user_id,request_id,target_project,'sealed');
      return jsonb_build_object('outcome','rejected','reason','validation','sealed',true,'request_id',request_id,'project_id',target_project);
    end;
    -- A committed retry is resolved outside the exception block; a later read
    -- failure must never be reported as a fresh rolled-back validation error.
    return public.uat_workflow_detail(target_project);
  end if;
  retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_action_anchor_mismatch'; end if;
  definition:=replace(definition,needle,replacement);
  needle:=$old$  if p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1' then
    perform uat_private.wf_forbidden();
  end if;$old$;
  replacement:=$new$  if p.config->>'workflow_kind'='planner_parallel_v1' or p.plan->>'workflow_kind'='planner_parallel_v1' then
    perform uat_private.wf_forbidden();
  end if;
  if action='save_draft' and
     coalesce(p.config->>'workflow_kind'='planner_parallel_v1',false) is distinct from
     coalesce(payload#>>'{config,workflow_kind}'='planner_parallel_v1',false) then
    perform uat_private.wf_forbidden();
  end if;$new$;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'parallel_kind_anchor_mismatch'; end if;
  execute replace(definition,needle,replacement);
  if not exists(select from pg_proc where oid=target and proowner=old_owner and proacl is not distinct from old_acl) then raise exception 'parallel_action_acl_changed'; end if;
end $action$;
do $guard$ begin
  if exists(select from pg_temp.parallel_engine_function_acl old left join pg_proc p on p.oid=old.oid
    where p.oid is null or p.proowner<>old.owner or p.proacl is distinct from old.acl) then raise exception 'parallel_engine_acl_changed'; end if;
end $guard$;

commit;
