begin;
-- Opt-in DAG for UAT. The legacy sequential engine is unchanged for existing projects.
create function uat_private.wf_graph_primary(p uat_private.workflow_project) returns integer
language sql immutable set search_path='' as $$
 select coalesce((select (n-1)::int from jsonb_array_elements(p.runtime->'stages')
 with ordinality x(stage,n) where stage->>'status' in ('assigned','review') order by n limit 1),
 ((p.runtime->>'current_index')::int))
$$;
revoke all on function uat_private.wf_graph_primary(uat_private.workflow_project) from public;
create function uat_private.wf_graph_unlock(p uat_private.workflow_project,m public.uat_members,approved_stage uuid)
returns uat_private.workflow_project language plpgsql set search_path='' as $$
declare r record; now_at timestamptz:=statement_timestamp(); approved_ids jsonb; tail jsonb;
begin
 select coalesce(jsonb_agg(stage->'id'),'[]') into approved_ids
 from jsonb_array_elements(p.runtime->'stages') x(stage) where stage->>'status'='approved';
 for r in select c.stage,(c.n-1)::int as idx from jsonb_array_elements(p.plan->'stages') with ordinality c(stage,n)
 where p.runtime->'stages'->((c.n-1)::int)->>'status'='waiting' and approved_ids @> (c.stage->'depends_on')
 loop
   p.runtime:=jsonb_set(p.runtime,array['stages',r.idx::text],
      (p.runtime->'stages'->r.idx)||jsonb_build_object('status','assigned','available_at',now_at));
   perform uat_private.wf_event(p.id,m,'handoff',jsonb_build_object('stage_id',approved_stage,
     'next_stage_id',r.stage->'id','assignee_id',r.stage->'assignee_id','due_on',r.stage->'work_due',
     'depends_on',r.stage->'depends_on'));
 end loop;
 if not exists(select from jsonb_array_elements(p.runtime->'stages') x(stage) where stage->>'status'<>'approved') then
   tail:=p.runtime->'stages'->-1;
   p.status:='closed';p.delivered_at:=(tail->'submissions'->-1->>'submitted_at')::timestamptz;
   p.closed_at:=now_at;
   perform uat_private.wf_event(p.id,m,'closed',jsonb_build_object('stage_id',approved_stage,
     'delivered_at',p.delivered_at,'closed_at',now_at));
 end if;
 return p;
end $$;
revoke all on function uat_private.wf_graph_unlock(uat_private.workflow_project,public.uat_members,uuid) from public;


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
      elsif (i=1 and deps<>'[]') or (i>1 and (deps='[]' or jsonb_array_length(deps)>19)) then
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
  return e;
end $$;

create or replace function uat_private.wf_review(p uat_private.workflow_project,m public.uat_members,operation text,input jsonb) returns uat_private.workflow_project
language plpgsql set search_path='' as $$
declare idx int:=(p.runtime->>'current_index')::int; s jsonb:=p.runtime->'stages'->idx; cfg jsonb:=p.plan->'stages'->idx;
  rd jsonb:=s->'rounds'->-1; sl jsonb; slot_index int; info jsonb; replacement text:=input->>'substitute_id'; reason text:=uat_private.wf_text(input->'reason');
  now_at timestamptz:=statement_timestamp(); next_cfg jsonb; cancelled jsonb;
begin
  if s->>'status'<>'review' or rd->>'id' is distinct from input->>'round_id' or rd->>'status'<>'pending' then perform uat_private.wf_conflict(); end if;
  select value,(n-1)::int into sl,slot_index from jsonb_array_elements(rd->'slots') with ordinality as t(value,n) where value->>'id'=input->>'slot_id';
  if sl is null or sl->>'status'<>'pending' then perform uat_private.wf_conflict(); end if;
  info:=jsonb_build_object('stage_id',s->'id','round_id',rd->'id','revision_id',rd->'revision_id','slot_id',sl->'id','reason',reason);
  if operation='replace_reviewer' then
    if not uat_private.wf_plans(p,m) then perform uat_private.wf_forbidden(); end if;
    if coalesce(reason,'')='' then perform uat_private.wf_invalid('reason','Enter a replacement reason'); end if;
    if not uat_private.wf_can_substitute(replacement,cfg->>'assignee_id',rd->'slots') then
      perform uat_private.wf_invalid('substitute_id','Select a distinct eligible substitute');
    end if;
    info:=info||jsonb_build_object('old_reviewer_id',sl->'reviewer_id','substitute_id',replacement);
    sl:=sl||jsonb_build_object('reviewer_id',replacement,'replaced_at',now_at); rd:=jsonb_set(rd,array['slots',slot_index::text],sl);
    perform uat_private.wf_event(p.id,m,'reviewer_replaced',info);
  else
    if sl->>'reviewer_id'<>m.user_id::text or cfg->>'assignee_id'=m.user_id::text then perform uat_private.wf_forbidden(); end if;
    if coalesce(input->>'decision','') not in ('return','approve') then perform uat_private.wf_invalid('decision','Choose approve or return'); end if;
    if input->>'decision'='return' and coalesce(reason,'')='' then perform uat_private.wf_invalid('reason','Enter feedback for the submitter'); end if;
    sl:=sl||jsonb_build_object('status',case when input->>'decision'='return' then 'rejected' else 'approved' end,'decision_at',now_at,'reason',reason);
    rd:=jsonb_set(rd,array['slots',slot_index::text],sl);
    perform uat_private.wf_event(p.id,m,case when input->>'decision'='return' then 'returned' else 'review_approved' end,info);
    if input->>'decision'='return' then
      select jsonb_agg(case when v->>'status'='pending' then v||'{"status":"cancelled"}' else v end order by n) into cancelled
        from jsonb_array_elements(rd->'slots') with ordinality as t(v,n);
      rd:=rd||jsonb_build_object('status','returned','closed_at',now_at,'slots',cancelled);
      s:=s||jsonb_build_object('status','assigned','returned_at',now_at);
    elsif not exists(select from jsonb_array_elements(rd->'slots') item where item->>'status'<>'approved') then
      rd:=rd||jsonb_build_object('status','approved','closed_at',now_at);
      s:=s||jsonb_build_object('status','approved','approved_at',now_at,'approved_revision_id',rd->'revision_id');
      if p.plan->>'stage_flow'='dependencies' then
        s:=jsonb_set(s,'{rounds,-1}',rd);
        p.runtime:=jsonb_set(p.runtime,array['stages',idx::text],s);
        return uat_private.wf_graph_unlock(p,m,(s->>'id')::uuid);
      end if;
      next_cfg:=p.plan->'stages'->(idx+1);
      if next_cfg is null then
        p.status:='closed'; p.delivered_at:=(s->'submissions'->-1->>'submitted_at')::timestamptz; p.closed_at:=now_at;
        perform uat_private.wf_event(p.id,m,'closed',info||jsonb_build_object('delivered_at',p.delivered_at,'closed_at',now_at));
      else
        p.runtime:=jsonb_set(p.runtime,'{current_index}',to_jsonb(idx+1));
        p.runtime:=jsonb_set(p.runtime,array['stages',(idx+1)::text],(p.runtime->'stages'->(idx+1))||jsonb_build_object('status','assigned','available_at',now_at));
        perform uat_private.wf_event(p.id,m,'handoff',info||jsonb_build_object('next_stage_id',next_cfg->'id','assignee_id',next_cfg->'assignee_id','due_on',next_cfg->'work_due'));
      end if;
    end if;
  end if;
  s:=jsonb_set(s,'{rounds,-1}',rd); p.runtime:=jsonb_set(p.runtime,array['stages',idx::text],s);
  return p;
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
  -- The receipt lock is always acquired before the project lock, including first creation.
  retry:=uat_private.wf_retry(m.user_id,request_id,jsonb_build_array(target_project,expected_version,action,payload));
  select * into p from uat_private.workflow_project where id=target_project for update; existing:=found;
  if action='create' then
    if m.system_role not in ('admin','co_admin') then perform uat_private.wf_forbidden(); end if;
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

create or replace function public.uat_workflow_detail(target_project uuid) returns jsonb language plpgsql stable security definer set search_path='' set timezone='UTC' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); p uat_private.workflow_project; idx int; s jsonb; owner boolean; assigned boolean; reviewing boolean; result jsonb; graph_caps jsonb;
begin
  select * into p from uat_private.workflow_project where id=target_project;
  if not found or not uat_private.wf_access(p,m) then perform uat_private.wf_forbidden(); end if;
  idx:=(p.runtime->>'current_index')::int; s:=p.runtime->'stages'->idx; owner:=uat_private.wf_plans(p,m);
  assigned:=coalesce(p.status='active' and s->>'status'='assigned' and p.plan->'stages'->idx->>'assignee_id'=m.user_id::text,false);
  reviewing:=p.status='active' and s->>'status'='review' and exists(select from jsonb_array_elements(s->'rounds'->-1->'slots') slot
    where slot->>'status'='pending' and slot->>'reviewer_id'=m.user_id::text);
  result:=to_jsonb(p)||jsonb_build_object('title',p.config->>'title','metrics',uat_private.wf_metrics(p),
    'capacity_bytes',6291456,'capacity_limit_bytes',6291456,
    'capabilities',jsonb_build_object('plan',owner,'submit',assigned,'extend',assigned,'review',coalesce(reviewing,false),
      'replace',coalesce(owner and p.status='active' and s->>'status'='review',false),'report',true),
    'history',(select coalesce(jsonb_agg(to_jsonb(e)-'project_id' order by seq),'[]') from uat_private.workflow_event e where project_id=p.id));
  if p.plan->>'stage_flow'='dependencies' then
    select coalesce(jsonb_object_agg(y.stage->>'id',jsonb_build_object(
      'submit',p.status='active' and y.stage->>'status'='assigned' and p.plan->'stages'->((y.n-1)::int)->>'assignee_id'=m.user_id::text,
      'review',p.status='active' and y.stage->>'status'='review' and exists(select from
        jsonb_array_elements(y.stage->'rounds'->-1->'slots') a where a->>'status'='pending' and a->>'reviewer_id'=m.user_id::text)
    )), '{}') into graph_caps from jsonb_array_elements(p.runtime->'stages') with ordinality y(stage,n);
    result:=result||jsonb_build_object('stage_capabilities',graph_caps);
  end if;
  -- A seven-digit placeholder includes the byte counter itself in this conservative measurement.
  return jsonb_set(result,'{capacity_bytes}',to_jsonb(octet_length(result::text)));
end $$;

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
      if cfg->>'assignee_id'=m.user_id::text then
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

create or replace function uat_private.wf_upload(p uat_private.workflow_project,stage uuid,owner_id uuid,m public.uat_members) returns boolean
language sql immutable set search_path='' as $$
  select case when p.plan->>'stage_flow'='dependencies' then coalesce(p.status='active' and owner_id=m.user_id and exists(
      select from jsonb_array_elements(p.runtime->'stages') with ordinality y(s,n)
      where y.s->>'id'=stage::text and y.s->>'status'='assigned'
      and p.plan->'stages'->((y.n-1)::int)->>'assignee_id'=m.user_id::text),false)
    else coalesce(p.status='active' and owner_id=m.user_id and
    p.runtime->'stages'->((p.runtime->>'current_index')::int)->>'status'='assigned' and
    p.plan->'stages'->((p.runtime->>'current_index')::int)->>'id'=stage::text and
    p.plan->'stages'->((p.runtime->>'current_index')::int)->>'assignee_id'=m.user_id::text,false) end
$$;

create or replace function uat_private.wf_draft_scope(p uat_private.workflow_project, person uuid, stage uuid)
returns boolean language sql stable set search_path='' as $$
 select coalesce(p.status='active' and exists(
   select from jsonb_array_elements(p.runtime->'stages') with ordinality y(s,n)
    where y.s->>'id'=stage::text and y.s->>'status'='assigned'
    and p.plan->'stages'->((y.n-1)::int)->>'assignee_id'=person::text
    and p.plan->'stages'->((y.n-1)::int)->>'submission_kind'='text'
    and (p.plan->>'stage_flow'='dependencies' or y.n-1=(p.runtime->>'current_index')::int)
 ),false)
$$;

-- Unapproved or superseded uploads are not made available to downstream assignees in dependency mode.
create or replace function uat_private.wf_artifact_visible(a uat_private.workflow_artifact,p uat_private.workflow_project,m public.uat_members) returns boolean
language sql immutable set search_path='' as $$
 select uat_private.wf_access(p,m) and (
  a.owner_id=m.user_id or uat_private.wf_plans(p,m) or (a.submitted and a.uploaded and (
    coalesce(p.plan->>'stage_flow','linear')<>'dependencies' or exists(
      select from jsonb_array_elements(p.runtime->'stages') s,
       lateral jsonb_array_elements(s->'rounds') r,
       lateral jsonb_array_elements(r->'slots') slot,
       lateral jsonb_array_elements(s->'submissions') rev
      where s->>'id'=a.stage_id::text and r->>'revision_id'=rev->>'id'
      and rev->'artifact_ids' ? a.id::text and slot->>'reviewer_id'=m.user_id::text
    ) or exists(
      with recursive inputs(id) as (
        select dep.value from jsonb_array_elements(p.plan->'stages') with ordinality c(s,n)
          cross join lateral jsonb_array_elements_text(c.s->'depends_on') dep(value)
          where p.runtime->'stages'->((c.n-1)::int)->>'status' in ('assigned','review','approved')
            and (c.s->>'assignee_id'=m.user_id::text or exists(
              select from jsonb_array_elements(p.runtime->'stages'->((c.n-1)::int)->'rounds'->-1->'slots') z
                where z->>'reviewer_id'=m.user_id::text))
        union
        select dep.value from inputs i join lateral jsonb_array_elements(p.plan->'stages') c(s) on c.s->>'id'=i.id
          cross join lateral jsonb_array_elements_text(c.s->'depends_on') dep(value)
      )
      select from inputs i join lateral jsonb_array_elements(p.runtime->'stages') s on s->>'id'=i.id
        cross join lateral jsonb_array_elements(s->'submissions') rev
      where i.id=a.stage_id::text and rev->>'id'=s->>'approved_revision_id' and rev->'artifact_ids' ? a.id::text
    )
  ))
 )
$$;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (33,'77bf84388ad2dde8fbb2335cb060151c8e4f34adc38dcad1453335fb676753f3','supabase/migrations/20261130100032_production_line_032.sql','af8f265333090d150a622e728a43a992a485c8316e207c0d9acce3a3085807dc');
commit;
