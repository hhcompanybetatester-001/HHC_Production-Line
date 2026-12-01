begin;
-- UAT only. Additive catalog; no existing workflow/Planner rows rewritten.
create table uat_private.workflow_template (
  id uuid primary key,
  version bigint not null check (version>0),
  release integer not null default 0 check (release>=0),
  archived boolean not null default false,
  config jsonb not null,
  edited_by uuid not null,
  edited_at timestamptz not null default statement_timestamp()
);
create table uat_private.workflow_template_release (
  template_id uuid not null references uat_private.workflow_template(id),
  release integer not null check(release>0),
  config jsonb not null,
  published_by uuid not null,
  published_at timestamptz not null default statement_timestamp(),
  primary key(template_id,release)
);
alter table uat_private.workflow_template enable row level security;
alter table uat_private.workflow_template_release enable row level security;
revoke all on uat_private.workflow_template, uat_private.workflow_template_release from public, anon, authenticated, service_role;

create function uat_private.wft_target(target jsonb, field text, required boolean, publish boolean)
returns text language plpgsql set search_path='' as $$
declare label text;
begin
  if target is null or target='null' then
    if required and publish then perform uat_private.wf_invalid(field,'Select a person or role'); end if;
    return null;
  end if;
  if jsonb_typeof(target)<>'object' then perform uat_private.wf_invalid(field,'Select a person or role'); end if;
  if target ? 'role' and (target-'role')='{}' then
    label:=uat_private.wf_text(target->'role');
    if label is null or label !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$' then
      perform uat_private.wf_invalid(field,'Use a role key of 1-32 letters, digits, underscores or hyphens');
    end if;
    return 'role:'||label;
  elsif target ? 'person_id' and (target-'person_id')='{}' then
    label:=uat_private.wf_uuid(uat_private.wf_text(target->'person_id'))::text;
    if label is null or (publish and not uat_private.wf_eligible(label)) then
      perform uat_private.wf_invalid(field,'Select an eligible person');
    end if;
    return 'person:'||label;
  end if;
  perform uat_private.wf_invalid(field,'Use either a named person or one role key');
  return null;
end $$;

create function uat_private.wft_validate(c jsonb,publish boolean)
returns void language plpgsql set search_path='' as $$
declare s jsonb; slot jsonb; n int:=0; j int; f text; key text; v text; assignee text; reviewer text; backup text; primaries text[]; backups text[];
begin
  if c is null or jsonb_typeof(c)<>'object' or octet_length(c::text)>32768 or
      c-array['name','job_type','stages']<>'{}' then perform uat_private.wf_invalid('config','Invalid or oversized template'); end if;
  foreach key in array array['name','job_type'] loop
    v:=c->>key;
    if jsonb_typeof(c->key) is distinct from 'string' or length(v)>100 or (publish and btrim(v)='') then perform uat_private.wf_invalid(key,'Enter a title of up to 100 characters'); end if;
  end loop;
  if jsonb_typeof(c->'stages') is distinct from 'array' then perform uat_private.wf_invalid('stages','Enter 1-20 stages'); end if;
  if jsonb_array_length(c->'stages') not between 1 and 20 then perform uat_private.wf_invalid('stages','Enter 1-20 stages'); end if;
  for s in select value from jsonb_array_elements(c->'stages') loop
    f:='stages.'||n;
    if jsonb_typeof(s)<>'object' or s-array['title','brief','deliverable','submission_kind','work_weight','review_weight','min_work_days','min_review_days','assignee','reviewers']<>'{}' then
      perform uat_private.wf_invalid(f,'Invalid stage fields');
    end if;
    foreach key in array array['title','brief','deliverable'] loop
      v:=s->>key;
      if jsonb_typeof(s->key) is distinct from 'string' or length(v)>(case when key='title' then 100 else 2000 end) or (publish and btrim(v)='') then
        perform uat_private.wf_invalid(f||'.'||key,'Enter the stage title, brief and deliverable');
      end if;
    end loop;
    v:=uat_private.wf_text(s->'submission_kind');
    if v is null or v not in ('text','file','link') then perform uat_private.wf_invalid(f||'.submission_kind','Select an evidence type'); end if;
    foreach key in array array['work_weight','review_weight','min_work_days','min_review_days'] loop
      v:=s->>key;
      if jsonb_typeof(s->key) is distinct from 'number' or v !~ '^[1-9][0-9]{0,2}$' then
        perform uat_private.wf_invalid(f||'.'||key,'Enter a whole number from 1 to 999');
      end if;
    end loop;
    if jsonb_typeof(s->'reviewers') is distinct from 'array' then perform uat_private.wf_invalid(f||'.reviewers','Enter 1-8 required reviewers'); end if;
    if jsonb_array_length(s->'reviewers') not between 1 and 8 then perform uat_private.wf_invalid(f||'.reviewers','Enter 1-8 required reviewers'); end if;
    assignee:=uat_private.wft_target(s->'assignee',f||'.assignee',true,publish);
    primaries:=array[]::text[]; backups:=array[]::text[]; j:=0;
    for slot in select value from jsonb_array_elements(s->'reviewers') loop
      if jsonb_typeof(slot)<>'object' or slot-array['reviewer','backup']<>'{}' then perform uat_private.wf_invalid(f||'.reviewers','Invalid reviewer fields'); end if;
      reviewer:=uat_private.wft_target(slot->'reviewer',f||'.reviewers.'||j||'.reviewer',true,publish);
      backup:=uat_private.wft_target(slot->'backup',f||'.reviewers.'||j||'.backup',false,publish);
      if publish and (reviewer=assignee or reviewer=any(primaries) or reviewer=any(backups) or
        (backup is not null and (backup=assignee or backup=reviewer or backup=any(primaries)))) then
        perform uat_private.wf_invalid(f||'.reviewers.'||j,'Reviewer/backup conflicts with a required role or person');
      end if;
      if reviewer is not null then primaries:=array_append(primaries,reviewer); end if;
      if backup is not null then backups:=array_append(backups,backup); end if;
      j:=j+1;
    end loop;
    n:=n+1;
  end loop;
end $$;

create function public.uat_workflow_templates()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w');
begin
  if m.system_role not in ('admin','co_admin') then perform uat_private.wf_forbidden(); end if;
  return (select jsonb_build_object('templates',coalesce(jsonb_agg(
    jsonb_build_object('id',t.id,'release',t.release,'archived',t.archived,'config',r.config,'published_at',r.published_at)
    || case when m.system_role='admin' then jsonb_build_object('version',t.version,'draft',t.config,'edited_at',t.edited_at) else '{}'::jsonb end
    order by lower(coalesce(r.config->>'job_type',t.config->>'job_type')), lower(coalesce(r.config->>'name',t.config->>'name')),t.id),'[]'))
  from uat_private.workflow_template t
  left join uat_private.workflow_template_release r on r.template_id=t.id and r.release=t.release
  where m.system_role='admin' or (not t.archived and t.release>0));
end $$;

create function public.uat_workflow_template_write(target_template uuid, expected_version bigint,
  operation text, configuration jsonb, request_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); t uat_private.workflow_template; result jsonb;
begin
  if m.system_role<>'admin' then perform uat_private.wf_forbidden(); end if;
  if target_template is null or expected_version is null or expected_version<0 or operation is null or
      operation not in ('save','publish','archive') or configuration is null or (operation<>'save' and configuration<>'{}')
  then perform uat_private.wf_invalid('operation','Invalid template operation'); end if;
  if operation='save' then perform uat_private.wft_validate(configuration,false); end if;
  if uat_private.wf_retry(m.user_id,request_id,jsonb_build_array('template',target_template,expected_version,operation,configuration)) then
    return (select r.settings_result from uat_private.workflow_receipt r where r.actor_id=m.user_id and r.request_id=$5);
  end if;
  if expected_version=0 then
    if operation<>'save' then perform uat_private.wf_conflict(); end if;
    perform pg_advisory_xact_lock(472087921);
    if (select count(*) from uat_private.workflow_template)>=80 then perform uat_private.wf_invalid('config','Template catalog limit reached (80)'); end if;
    insert into uat_private.workflow_template(id,version,config,edited_by) values(target_template,1,configuration,m.user_id)
    on conflict do nothing returning * into t;
    if not found then perform uat_private.wf_conflict(); end if;
  else
    select * into t from uat_private.workflow_template where id=target_template for update;
    if not found then raise exception 'workflow_not_found' using errcode='PT404'; end if;
    if t.version<>expected_version then perform uat_private.wf_conflict(); end if;
    if operation='publish' then
      if t.release>=1000 then perform uat_private.wf_invalid('config','Template release limit reached (1000)'); end if;
      perform uat_private.wft_validate(t.config,true);
      insert into uat_private.workflow_template_release(template_id,release,config,published_by)
      values(t.id,t.release+1,t.config,m.user_id);
    end if;
    update uat_private.workflow_template set version=version+1,edited_by=m.user_id,edited_at=statement_timestamp(),
      config=case when operation='save' then configuration else config end,
      release=release+case when operation='publish' then 1 else 0 end,
      archived=case when operation='archive' then true when operation='publish' then false else archived end
    where id=target_template returning * into t;
  end if;
  result:=jsonb_build_object('id',t.id,'version',t.version,'release',t.release,'archived',t.archived,'config',t.config);
  update uat_private.workflow_receipt r set settings_result=result where r.actor_id=m.user_id and r.request_id=$5;
  return result;
end $$;

create function uat_private.wft_resolve(target jsonb,bindings jsonb,field text) returns text
language plpgsql stable set search_path='' as $$
declare result text;
begin
  if target is null or target='null' then return null; end if;
  result:=uat_private.wf_uuid(uat_private.wf_text(case when target ? 'role' then bindings->(target->>'role') else target->'person_id' end))::text;
  if result is null or not uat_private.wf_eligible(result) then perform uat_private.wf_invalid(field,'Map every role to a currently eligible person'); end if;
  return result;
end $$;

create function public.uat_workflow_template_apply(target_template uuid,target_release integer,bindings jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); c jsonb; s jsonb; slot jsonb; items jsonb:='[]'; slots jsonb;
  n int:=0; j int; f text; assignee text; reviewer text; backup text; primaries text[]; backups text[];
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
    items:=items||jsonb_build_array((s-array['assignee','reviewers'])||jsonb_build_object('id',gen_random_uuid(),
      'assignee_id',assignee,'reviewers',slots,'work_due','','review_due','','manual_work_due',false,'manual_review_due',false));
    n:=n+1;
  end loop;
  return jsonb_build_object('template',jsonb_build_object('id',target_template,'release',target_release,
    'name',c->>'name','job_type',c->>'job_type'),'stages',items);
end $$;

revoke all on function uat_private.wft_target(jsonb,text,boolean,boolean),
  uat_private.wft_validate(jsonb,boolean),uat_private.wft_resolve(jsonb,jsonb,text) from public,anon,authenticated,service_role;
revoke all on function public.uat_workflow_templates(), public.uat_workflow_template_write(uuid,bigint,text,jsonb,uuid),
  public.uat_workflow_template_apply(uuid,integer,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.uat_workflow_templates(), public.uat_workflow_template_write(uuid,bigint,text,jsonb,uuid),
  public.uat_workflow_template_apply(uuid,integer,jsonb) to authenticated;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (31,'19f0584c8f7624a665691630d2024d73714f43dc9ef7fb432b804ea32b15b447','supabase/migrations/20261130100030_production_line_030.sql','90c35e36e2da445750eda88d50d1c47eef6e904e203223a51abae9bbb1593bf4');
commit;
