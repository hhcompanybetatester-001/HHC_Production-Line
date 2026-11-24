-- UAT-only project workflows. Legacy Planner JSON is never written by these routines.
create table uat_private.workflow_defaults (
  singleton boolean primary key default true check(singleton),
  version bigint not null default 1,
  policy jsonb not null
);
insert into uat_private.workflow_defaults(policy) values
  ('{"timezone":"Asia/Bangkok","cutoff":"23:59","day_policy":{"mode":"calendar","weekdays":[1,2,3,4,5],"holidays":[]}}');

create table uat_private.workflow_project (
  id uuid primary key,
  planner_id uuid not null,
  status text not null default 'draft' check(status in ('draft','active','closed')),
  version bigint not null default 0,
  schedule_version bigint not null default 0,
  config jsonb not null,
  people jsonb not null default '[]',
  baseline jsonb,
  plan jsonb,
  runtime jsonb not null default '{"current_index":0,"stages":[],"extensions":[],"blockers":[]}',
  started_at timestamptz, delivered_at timestamptz, closed_at timestamptz
);
create table uat_private.workflow_event (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references uat_private.workflow_project,
  seq bigint generated always as identity,
  actor_id uuid not null, actor_name text not null,
  type text not null, created_at timestamptz not null default statement_timestamp(),
  detail jsonb not null
);
create unique index workflow_event_order on uat_private.workflow_event(project_id,seq);
create table uat_private.workflow_receipt (
  actor_id uuid not null, request_id uuid not null,
  fingerprint text not null, settings_result jsonb,
  primary key(actor_id,request_id)
);
create table uat_private.workflow_artifact (
  id uuid primary key, project_id uuid not null references uat_private.workflow_project,
  stage_id uuid not null, owner_id uuid not null, path text not null unique, filename text not null,
  mime_type text not null, byte_size bigint not null, sha256_hex text not null,
  uploaded boolean not null default false, submitted boolean not null default false
);
create index workflow_artifact_project on uat_private.workflow_artifact(project_id);
alter table uat_private.workflow_defaults enable row level security;
alter table uat_private.workflow_project enable row level security;
alter table uat_private.workflow_event enable row level security;
alter table uat_private.workflow_receipt enable row level security;
alter table uat_private.workflow_artifact enable row level security;
revoke all on uat_private.workflow_defaults,uat_private.workflow_project,uat_private.workflow_event,
  uat_private.workflow_receipt,uat_private.workflow_artifact from public,anon,authenticated,service_role;
revoke all on sequence uat_private.workflow_event_seq_seq from public,anon,authenticated,service_role;

create function uat_private.wf_error(field text,message text) returns jsonb
language sql immutable set search_path='' as $$
  select jsonb_build_array(jsonb_build_object('field',field,'message',message))
$$;

create function uat_private.wf_invalid(field text,message text) returns void
language plpgsql set search_path='' as $$
begin
  raise exception 'workflow_invalid' using errcode='22023',detail=uat_private.wf_error(field,message)::text;
end $$;

create function uat_private.wf_forbidden() returns void language plpgsql set search_path='' as $$
begin raise exception 'workflow_forbidden' using errcode='42501'; end $$;
create function uat_private.wf_conflict() returns void language plpgsql set search_path='' as $$
begin raise exception 'workflow_conflict' using errcode='PT409'; end $$;

create function uat_private.wf_text(value jsonb) returns text language sql immutable set search_path='' as $$
  select case when jsonb_typeof(value)='string' then nullif(regexp_replace(value#>>'{}','^[[:space:]]+|[[:space:]]+$','','g'),'') end
$$;
create function uat_private.wf_uuid(value text) returns uuid language sql immutable set search_path='' as $$
  select case when value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then value::uuid end
$$;
create function uat_private.wf_date(value text) returns date language plpgsql immutable set search_path='' as $$
begin
  if value ~ '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$' then return value::date; end if;
  return null;
exception when datetime_field_overflow or invalid_datetime_format then return null;
end $$;
create function uat_private.wf_eligible(person text, planner boolean default false) returns boolean
language sql stable set search_path='' as $$
  select exists(select from public.uat_members m where m.user_id=uat_private.wf_uuid(person) and m.active
    and m.deleted_at is null and m.planner_role in ('team','admin') and 'w'=any(m.planner_tabs)
    and (not planner or m.system_role in ('admin','co_admin')))
$$;
create function uat_private.wf_person(m public.uat_members) returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object('user_id',m.user_id,'username',m.username,'full_name',m.full_name,
    'planner_person_id',m.planner_person_id,'can_plan',m.system_role in ('admin','co_admin'))
$$;
create function uat_private.wf_people() returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(uat_private.wf_person(m) order by m.full_name,m.user_id),'[]')
  from public.uat_members m where m.active and m.deleted_at is null and m.planner_role in ('team','admin') and 'w'=any(m.planner_tabs)
$$;
create function uat_private.wf_plans(p uat_private.workflow_project,m public.uat_members) returns boolean
language sql immutable set search_path='' as $$
  select m.system_role='admin' or (m.system_role='co_admin' and p.planner_id=m.user_id)
$$;
create function uat_private.wf_access(p uat_private.workflow_project,m public.uat_members) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(uat_private.wf_plans(p,m) or (p.status<>'draft' and (
    exists(select from jsonb_array_elements(p.config->'stages') s where s->>'assignee_id'=m.user_id::text or
      exists(select from jsonb_array_elements(s->'reviewers') r where m.user_id::text in (r->>'reviewer_id',r->>'backup_id')))
    or exists(select from jsonb_array_elements(p.runtime->'stages') s, jsonb_array_elements(s->'rounds') r,
      jsonb_array_elements(r->'slots') slot where slot->>'reviewer_id'=m.user_id::text)
  )),false)
$$;
create function uat_private.wf_policy_errors(c jsonb) returns jsonb language plpgsql immutable set search_path='' as $$
declare e jsonb:='[]'; d jsonb:=c->'day_policy'; v jsonb;
begin
  if c->>'timezone' is distinct from 'Asia/Bangkok' then e:=e||uat_private.wf_error('timezone','Select Asia/Bangkok'); end if;
  if coalesce(c->>'cutoff','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then e:=e||uat_private.wf_error('cutoff','Use HH:MM (24 hour)'); end if;
  if coalesce(d->>'mode','') not in ('calendar','working') then e:=e||uat_private.wf_error('day_policy.mode','Select calendar or working days'); end if;
  if jsonb_typeof(d->'weekdays') is distinct from 'array' then e:=e||uat_private.wf_error('day_policy.weekdays','Select weekdays 1 through 7');
  elsif jsonb_array_length(d->'weekdays') not between 1 and 7 or exists(select from jsonb_array_elements(d->'weekdays') x group by x having count(*)>1 or x::text !~ '^[1-7]$') then
    e:=e||uat_private.wf_error('day_policy.weekdays','Select distinct weekdays 1 through 7');
  end if;
  if jsonb_typeof(d->'holidays') is distinct from 'array' then e:=e||uat_private.wf_error('day_policy.holidays','Supply a list of holiday dates');
  elsif jsonb_array_length(d->'holidays')>1000 or exists(select from jsonb_array_elements_text(d->'holidays') x where uat_private.wf_date(x) is null) then
    e:=e||uat_private.wf_error('day_policy.holidays','Use up to 1000 ISO holiday dates');
  end if;
  return e;
end $$;
create function uat_private.wf_policy(c jsonb) returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object('timezone',c->'timezone','cutoff',c->'cutoff','day_policy',c->'day_policy')
$$;
create function public.uat_workflow_context() returns jsonb language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w');
begin
  return jsonb_build_object('profile',jsonb_build_object('user_id',m.user_id,'full_name',m.full_name,'username',m.username,
    'system_role',m.system_role,'planner_role',m.planner_role),'can_create',m.system_role in ('admin','co_admin'),
    'can_settings',m.system_role='admin','defaults',(select policy||jsonb_build_object('version',version) from uat_private.workflow_defaults),
    'people',case when m.system_role in ('admin','co_admin') then uat_private.wf_people() else '[]'::jsonb end);
end $$;

-- Serialize retries even for simultaneous creates/settings or the same key used across projects.
create function uat_private.wf_retry(actor uuid, key uuid, input jsonb) returns boolean
language plpgsql set search_path='' as $$
declare digest_input text:=encode(extensions.digest(input::text,'sha256'),'hex'); old text;
begin
  if key is null then perform uat_private.wf_invalid('request_id','A request UUID is required'); end if;
  insert into uat_private.workflow_receipt(actor_id,request_id,fingerprint) values(actor,key,digest_input) on conflict do nothing;
  if found then return false; end if;
  select fingerprint into old from uat_private.workflow_receipt where actor_id=actor and request_id=key;
  if old is distinct from digest_input then perform uat_private.wf_conflict(); end if;
  return true;
end $$;
create function public.uat_workflow_settings_save(expected_version bigint,configuration jsonb,request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); errors jsonb; result jsonb;
begin
  if m.system_role<>'admin' then perform uat_private.wf_forbidden(); end if;
  if uat_private.wf_retry(m.user_id,request_id,jsonb_build_array('settings',expected_version,configuration)) then
    return (select settings_result from uat_private.workflow_receipt r where r.actor_id=m.user_id and r.request_id=$3);
  end if;
  errors:=uat_private.wf_policy_errors(configuration);
  if errors<>'[]' then raise exception 'workflow_invalid' using errcode='22023',detail=errors::text; end if;
  update uat_private.workflow_defaults set policy=uat_private.wf_policy(configuration),version=version+1 where version=expected_version
    returning policy||jsonb_build_object('version',version) into result;
  if not found then perform uat_private.wf_conflict(); end if;
  update uat_private.workflow_receipt r set settings_result=result where r.actor_id=m.user_id and r.request_id=$3;
  return result;
end $$;


create function uat_private.wf_draft_errors(c jsonb) returns jsonb language plpgsql immutable set search_path='' as $$
declare e jsonb:='[]'; s jsonb; r jsonb; i int:=0; j int; field text; k text; ids text[]:='{}'; slots text[]:='{}';
begin
  if jsonb_typeof(c) is distinct from 'object' or octet_length(c::text)>262144 then return uat_private.wf_error('config','Supply a configuration under 256 KiB'); end if;
  if jsonb_typeof(c->'title') is distinct from 'string' or coalesce(length(uat_private.wf_text(c->'title')),0) not between 1 and 240 then e:=e||uat_private.wf_error('title','Enter a title of 1–240 characters'); end if;
  foreach k in array array['brief','starts_on','delivery_on'] loop
    if c ? k and jsonb_typeof(c->k) not in ('null','string') then e:=e||uat_private.wf_error(k,'Enter text or leave this field empty'); end if;
  end loop;
  if jsonb_typeof(c->'stages') is distinct from 'array' then return e||uat_private.wf_error('stages','Supply an ordered list of stages'); end if;
  if jsonb_array_length(c->'stages')>20 then return e||uat_private.wf_error('stages','Use up to 20 stages'); end if;
  for s in select * from jsonb_array_elements(c->'stages') loop
    field:='stages.'||i; i:=i+1;
    if uat_private.wf_uuid(s->>'id') is null or s->>'id'=any(ids) then e:=e||uat_private.wf_error(field||'.id','Use a unique stage UUID'); end if;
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

create function uat_private.wf_weight(value jsonb) returns numeric language sql immutable set search_path='' as $$
  select case when jsonb_typeof(value)='number' and length(value::text)<=16 and value::text ~ '^[0-9]+([.][0-9]+)?$'
    then nullif(value::text::numeric,0) end
$$;
-- Count schedule days in (initial, final], without enumerating an unbounded project window.
create function uat_private.wf_day_count(initial date, final date, policy jsonb) returns int
language plpgsql immutable strict set search_path='' as $$
declare span int:=greatest(0,final-initial); tail int; excluded int;
begin
  if policy->>'mode'='calendar' then return span; end if;
  select count(*) into tail from generate_series(1,span%7) n
    where (policy->'weekdays') @> to_jsonb(extract(isodow from initial+n)::int);
  select count(distinct h) into excluded from jsonb_array_elements_text(policy->'holidays') h
    where h>initial::text and h<=final::text and (policy->'weekdays') @> to_jsonb(extract(isodow from h::date)::int);
  return (span/7)*jsonb_array_length(policy->'weekdays')+tail-excluded;
end $$;
create function uat_private.wf_day_at(initial date,final date,day_offset int,policy jsonb) returns date
language plpgsql immutable strict set search_path='' as $$
declare lower_day date:=initial; upper_day date:=final; middle date;
begin
  if day_offset=0 or policy->>'mode'='calendar' then return initial+day_offset; end if;
  while lower_day<upper_day loop
    middle:=lower_day+(upper_day-lower_day)/2;
    if uat_private.wf_day_count(initial,middle,policy)<day_offset then lower_day:=middle+1; else upper_day:=middle; end if;
  end loop;
  return lower_day;
end $$;
create function uat_private.wf_preview(c jsonb, check_people boolean default true) returns jsonb
language plpgsql stable set search_path='' as $$
declare
  errors jsonb:=uat_private.wf_draft_errors(c); suggestions jsonb:='[]'; stage jsonb; slot jsonb;
  total numeric:=0; cumulative numeric:=0; wt numeric; minimum_days numeric; offset_days int;
  first_day date:=uat_private.wf_date(c->>'starts_on'); last_day date:=uat_private.wf_date(c->>'delivery_on');
  window_days int; previous date:=first_day; prev_offset int:=0; effective_offset int;
  actual date; suggested date; suggestion jsonb; kind text; field text; i int:=0; j int;
  policy_errors jsonb:=uat_private.wf_policy_errors(c);
begin
  if errors<>'[]' then return jsonb_build_object('valid',false,'errors',errors,'suggestions',suggestions,'window_days',null); end if;
  errors:=errors||policy_errors;
  if uat_private.wf_text(c->'brief') is null then errors:=errors||uat_private.wf_error('brief','Enter the project brief'); end if;
  if first_day is null then errors:=errors||uat_private.wf_error('starts_on','Enter an ISO start date'); end if;
  if last_day is null or first_day is null or last_day<=first_day then
    errors:=errors||uat_private.wf_error('delivery_on','Choose a final date after the project start');
  elsif policy_errors='[]' then
    window_days:=uat_private.wf_day_count(first_day,last_day,c->'day_policy');
  end if;
  if jsonb_array_length(c->'stages')=0 then errors:=errors||uat_private.wf_error('stages','Add at least one stage'); end if;
  for stage in select * from jsonb_array_elements(c->'stages') loop
    total:=total+uat_private.wf_weight(stage->'work_weight')+uat_private.wf_weight(stage->'review_weight');
  end loop;
  for stage in select * from jsonb_array_elements(c->'stages') loop
    field:='stages.'||i;
    foreach kind in array array['title','brief','deliverable'] loop
      if uat_private.wf_text(stage->kind) is null then errors:=errors||uat_private.wf_error(field||'.'||kind,'Enter '||kind); end if;
    end loop;
    if coalesce(stage->>'submission_kind','') not in ('text','file','link') then errors:=errors||uat_private.wf_error(field||'.submission_kind','Select text, file or link'); end if;
    if check_people and not uat_private.wf_eligible(stage->>'assignee_id') then errors:=errors||uat_private.wf_error(field||'.assignee_id','Select an eligible assignee'); end if;
    if jsonb_array_length(stage->'reviewers')=0 then errors:=errors||uat_private.wf_error(field||'.reviewers','Select at least one reviewer'); end if;
    j:=0;
    for slot in select * from jsonb_array_elements(stage->'reviewers') loop
      foreach kind in array array['reviewer_id','backup_id'] loop
        if kind='backup_id' and coalesce(slot->>kind,'')='' then continue; end if;
        if (check_people and not uat_private.wf_eligible(slot->>kind)) or slot->>kind=stage->>'assignee_id'
          or exists(select from jsonb_array_elements(stage->'reviewers') required
            where required->>'reviewer_id'=slot->>kind and (kind='backup_id' or required->>'id'<>slot->>'id')) then
          errors:=errors||uat_private.wf_error(field||'.reviewers.'||j||'.'||kind,'Select a distinct eligible person other than the assignee');
        end if;
      end loop;
      j:=j+1;
    end loop;
    suggestion:=jsonb_build_object('stage_id',stage->'id');
    foreach kind in array array['work','review'] loop
      wt:=uat_private.wf_weight(stage->(kind||'_weight')); minimum_days:=uat_private.wf_weight(stage->('min_'||kind||'_days'));
      if wt is null then errors:=errors||uat_private.wf_error(field||'.'||kind||'_weight','Enter a positive interval weight'); end if;
      if minimum_days is null or minimum_days<>trunc(minimum_days) then errors:=errors||uat_private.wf_error(field||'.min_'||kind||'_days','Enter a positive whole number of days'); end if;
      cumulative:=cumulative+wt; offset_days:=floor(window_days*cumulative/nullif(total,0));
      suggested:=uat_private.wf_day_at(first_day,last_day,offset_days,c->'day_policy');
      if kind='review' and i=jsonb_array_length(c->'stages')-1 then suggested:=last_day; end if;
      suggestion:=suggestion||jsonb_build_object(kind||'_offset',offset_days,kind||'_due',suggested);
      if stage->('manual_'||kind||'_due')='true' then actual:=uat_private.wf_date(stage->>(kind||'_due')); else actual:=suggested; end if;
      if policy_errors='[]' then effective_offset:=uat_private.wf_day_count(first_day,actual,c->'day_policy'); end if;
      if actual is null or actual<first_day or actual>last_day or actual<=previous or effective_offset-prev_offset<minimum_days
        or (kind='review' and i=jsonb_array_length(c->'stages')-1 and actual<>last_day) then
        errors:=errors||uat_private.wf_error(field||'.'||kind||'_due','Select an ordered date inside the project window with the required interval; final review must match delivery');
      end if;
      previous:=actual; prev_offset:=effective_offset;
    end loop;
    suggestions:=suggestions||jsonb_build_array(suggestion); i:=i+1;
  end loop;
  return jsonb_build_object('valid',errors='[]','errors',errors,'suggestions',suggestions,'window_days',window_days);
end $$;
create function public.uat_workflow_preview(configuration jsonb) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w');
begin
  if m.system_role not in ('admin','co_admin') then perform uat_private.wf_forbidden(); end if;
  return uat_private.wf_preview(configuration);
end $$;

create function uat_private.wf_event(project uuid,m public.uat_members,event_type text,info jsonb) returns void
language sql set search_path='' as $$
  insert into uat_private.workflow_event(project_id,actor_id,actor_name,type,detail) values(project,m.user_id,m.full_name,event_type,info)
$$;
-- Deadline is inclusive throughout the configured local minute.
create function uat_private.wf_cutoff(due text,cutoff text) returns timestamptz language sql immutable set search_path='' as $$
  select (due::date+cutoff::time+interval '1 minute') at time zone 'Asia/Bangkok'
$$;


create function uat_private.wf_metrics(p uat_private.workflow_project) returns jsonb language plpgsql stable set search_path='' as $$
declare stages jsonb:='[]'; s jsonb; first_sub jsonb; last_sub jsonb; review_seconds numeric; stage_count int; rework int:=0; i int:=0;
  approved_changes int; replacements int; ext jsonb; expected_at timestamptz; current_submission jsonb;
begin
  for s in select * from jsonb_array_elements(p.runtime->'stages') loop
    stage_count:=jsonb_array_length(s->'submissions'); rework:=rework+greatest(stage_count-1,0);
    first_sub:=s->'submissions'->0; last_sub:=s->'submissions'->-1;
    select coalesce(sum(extract(epoch from(coalesce((r->>'closed_at')::timestamptz,statement_timestamp())-(r->>'opened_at')::timestamptz))),0)
      into review_seconds from jsonb_array_elements(s->'rounds') r;
    expected_at:=case when i=0 then p.started_at else uat_private.wf_cutoff(p.plan->'stages'->(i-1)->>'review_due',p.config->>'cutoff') end;
    stages:=stages||jsonb_build_array(jsonb_build_object('stage_id',s->'id','available_at',s->'available_at','submitted_at',last_sub->'submitted_at',
      'handoff_at',s->'approved_at','first_submitted_at',first_sub->'submitted_at','first_submission_on_time',first_sub->'approved_on_time',
      'baseline_on_time',last_sub->'baseline_on_time','approved_on_time',last_sub->'approved_on_time','accepted_on_time',case when s->>'status'='approved' then last_sub->'approved_on_time' end,
      'review_seconds',review_seconds,'upstream_wait_seconds',case when s->>'available_at' is not null then greatest(0,extract(epoch from ((s->>'available_at')::timestamptz-expected_at))) end,
      'rework_rounds',greatest(0,stage_count-1)));
    i:=i+1;
  end loop;
  select count(*) into replacements from uat_private.workflow_event where project_id=p.id and type='reviewer_replaced';
  select coalesce(sum((c->'old_work_due'<>c->'new_work_due')::int+(c->'old_review_due'<>c->'new_review_due')::int),0)
    into approved_changes from jsonb_array_elements(p.runtime->'extensions') x,jsonb_array_elements(x->'changes') c where x->>'status'='approved';
  select jsonb_build_object('extension_pending',count(*) filter(where x->>'status'='pending'),'extension_approved',count(*) filter(where x->>'status'='approved'),
    'extension_rejected',count(*) filter(where x->>'status'='rejected'),'extension_superseded',count(*) filter(where x->>'status'='superseded'))
    into ext from jsonb_array_elements(p.runtime->'extensions') x;
  return ext||jsonb_build_object('stages',stages,'rework_rounds',rework,'reviewer_replacements',replacements,'approved_date_changes',approved_changes);
end $$;

-- Project history keeps the first recorded identity even after a reviewer is replaced or
-- loses access. The live picker and all authorization checks use current memberships.
create function uat_private.wf_project_people(p uat_private.workflow_project) returns jsonb language sql stable set search_path='' as $$
  with stages as (select * from jsonb_array_elements(p.config->'stages')),
  required as (select r from stages s,jsonb_array_elements(s.value->'reviewers') r),
  identities(person) as (
    select p.planner_id union select uat_private.wf_uuid(value->>'assignee_id') from stages
    union select uat_private.wf_uuid(r->>'reviewer_id') from required
    union select uat_private.wf_uuid(r->>'backup_id') from required
    union select uat_private.wf_uuid(slot->>'reviewer_id') from jsonb_array_elements(p.runtime->'stages') s,
      jsonb_array_elements(s->'rounds') r,jsonb_array_elements(r->'slots') slot
  ), recorded as (select value as person from jsonb_array_elements(p.people)),
  project_people as (
    select person from recorded
    union all
    select uat_private.wf_person(m) from identities i join public.uat_members m on m.user_id=i.person
      where m.active and m.deleted_at is null and m.planner_role in ('team','admin') and 'w'=any(m.planner_tabs)
        and not exists(select from recorded r where r.person->>'user_id'=m.user_id::text)
  )
  select coalesce(jsonb_agg(person order by person->>'full_name',person->>'user_id'),'[]') from project_people
$$;
create function public.uat_workflow_detail(target_project uuid) returns jsonb language plpgsql stable security definer set search_path='' set timezone='UTC' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); p uat_private.workflow_project; idx int; s jsonb; owner boolean; assigned boolean; reviewing boolean; result jsonb;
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
  -- A seven-digit placeholder includes the byte counter itself in this conservative measurement.
  return jsonb_set(result,'{capacity_bytes}',to_jsonb(octet_length(result::text)));
end $$;

create function uat_private.wf_command_detail(target uuid,input_bytes int) returns jsonb language plpgsql set search_path='' as $$
declare result jsonb; used int;
begin
  update uat_private.workflow_project p set people=uat_private.wf_project_people(p) where p.id=target;
  result:=public.uat_workflow_detail(target);
  -- Capability booleans differ by viewer and elapsed review seconds can gain digits on later reads.
  used:=(result->>'capacity_bytes')::int+128;
  if used>(result->>'capacity_limit_bytes')::int then
    perform uat_private.wf_invalid('project_capacity','Project history is at its 6 MiB capacity. Shorten this change and use retained files for large content.');
  elsif input_bytes>8192 and used>4194304 then
    perform uat_private.wf_invalid('project_capacity','Project history is nearing capacity. Keep this change under 8 KiB and use retained files for large content.');
  end if;
  return result;
end $$;

-- A backup's availability changes when they take a required slot in the current round.
create function uat_private.wf_can_substitute(person text,assignee text,slots jsonb) returns boolean
language sql stable set search_path='' as $$
  select uat_private.wf_eligible(person) and person is distinct from assignee
    and not exists(select from jsonb_array_elements(slots) slot where slot->>'reviewer_id'=person)
$$;

create function uat_private.wf_inbox_message(message text) returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object('message',left(message,512),'message_truncated',length(message)>512,'truncated',length(message)>512)
$$;
create function public.uat_workflow_list(after_project uuid default null,page_size integer default 50) returns jsonb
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
        for x in select * from jsonb_array_elements(p.runtime->'extensions') where value->>'status'='pending' loop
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
    select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'project_id',p.id,'kind',e.type,'created_at',e.created_at)
      ||uat_private.wf_inbox_message(e.type||' — '||coalesce(e.reason,'')) order by e.seq desc),'[]') into recent_notices
      from (select id,type,created_at,seq,detail->>'reason' as reason from uat_private.workflow_event
        where project_id=p.id and (detail->'notify_ids') ? m.user_id::text order by seq desc limit 20) e;
    notices:=notices||recent_notices;
  end loop;
  return jsonb_build_object('projects',projects,'tasks',tasks,'notifications',notices,'total_projects',total,'has_more',more,'next_cursor',cursor_id);
end $$;


create function uat_private.wf_draft(configuration jsonb,prior_policy jsonb,m public.uat_members) returns jsonb language plpgsql set search_path='' as $$
declare c jsonb; errors jsonb; stages jsonb;
begin
  c:='{"stages":[]}'::jsonb||prior_policy||configuration;
  if jsonb_typeof(c->'stages')='array' and octet_length(c::text)<=262144 then
    select coalesce(jsonb_agg(case when jsonb_typeof(s)='object' and not s ? 'reviewers' then s||'{"reviewers":[]}' else s end order by n),'[]') into stages
      from jsonb_array_elements(c->'stages') with ordinality as t(s,n);
    c:=jsonb_set(c,'{stages}',stages);
  end if;
  errors:=uat_private.wf_draft_errors(c)||uat_private.wf_policy_errors(c);
  if errors<>'[]' then raise exception 'workflow_invalid' using errcode='22023',detail=errors::text; end if;
  if m.system_role<>'admin' and uat_private.wf_policy(c)<>prior_policy then perform uat_private.wf_forbidden(); end if;
  return c;
end $$;
create function uat_private.wf_start(p uat_private.workflow_project,m public.uat_members) returns uat_private.workflow_project
language plpgsql set search_path='' as $$
declare preview jsonb:=uat_private.wf_preview(p.config); stage jsonb; suggestion jsonb; kind text; i int:=0; now_at timestamptz:=statement_timestamp();
begin
  if p.status<>'draft' then perform uat_private.wf_conflict(); end if;
  if not uat_private.wf_eligible(p.planner_id::text,true) then perform uat_private.wf_invalid('planner_id','Select an active planner'); end if;
  if preview->'valid'<>'true' then raise exception 'workflow_invalid' using errcode='22023',detail=(preview->'errors')::text; end if;
  for stage in select * from jsonb_array_elements(p.config->'stages') loop
    suggestion:=preview->'suggestions'->i;
    foreach kind in array array['work','review'] loop
      if (stage->('manual_'||kind||'_due')) is distinct from 'true'::jsonb then
        stage:=jsonb_set(stage,array[kind||'_due'],suggestion->(kind||'_due'));
      end if;
    end loop;
    p.config:=jsonb_set(p.config,array['stages',i::text],stage);
    p.runtime:=jsonb_insert(p.runtime,'{stages,-1}',jsonb_build_object('id',stage->'id','status',case when i=0 then 'assigned' else 'waiting' end,
      'available_at',case when i=0 then now_at end,'submissions','[]'::jsonb,'rounds','[]'::jsonb,'approved_revision_id',null,'approved_at',null),true);
    i:=i+1;
  end loop;
  p.status:='active'; p.started_at:=now_at; p.plan:=p.config; p.baseline:=p.config; p.schedule_version:=1;
  perform uat_private.wf_event(p.id,m,'started',jsonb_build_object('baseline',p.baseline));
  perform uat_private.wf_event(p.id,m,'assigned',jsonb_build_object('stage_id',p.plan#>'{stages,0,id}','assignee_id',p.plan#>'{stages,0,assignee_id}','due_on',p.plan#>'{stages,0,work_due}'));
  return p;
end $$;
create function uat_private.wf_submit(p uat_private.workflow_project,m public.uat_members,input jsonb) returns uat_private.workflow_project
language plpgsql set search_path='' as $$
declare idx int:=(p.runtime->>'current_index')::int; s jsonb:=p.runtime->'stages'->idx; cfg jsonb:=p.plan->'stages'->idx; ids jsonb:=coalesce(input->'artifact_ids','[]');
  sub jsonb; rd jsonb; slots jsonb; rid uuid:=gen_random_uuid(); round_id uuid:=gen_random_uuid(); info jsonb; x jsonb; i int:=0; now_at timestamptz:=statement_timestamp();
begin
  if cfg->>'assignee_id'<>m.user_id::text then perform uat_private.wf_forbidden(); end if;
  if s->>'status'<>'assigned' then perform uat_private.wf_conflict(); end if;
  if jsonb_typeof(ids) is distinct from 'array' then perform uat_private.wf_invalid('artifact_ids','Supply a list of uploaded artifacts'); end if;
  if jsonb_array_length(ids)>20 or exists(select from jsonb_array_elements_text(ids) v group by v having count(*)>1) then perform uat_private.wf_invalid('artifact_ids','Use up to 20 unique artifacts'); end if;
  if exists(select from jsonb_array_elements_text(ids) v where not exists(select from uat_private.workflow_artifact a
    where a.id=uat_private.wf_uuid(v) and a.uploaded and a.owner_id=m.user_id and a.project_id=p.id and a.stage_id=uat_private.wf_uuid(cfg->>'id'))) then
    perform uat_private.wf_invalid('artifact_ids','Each file needs a verified upload belonging to this stage');
  end if;
  if cfg->>'submission_kind'='text' and uat_private.wf_text(input->'body') is null then perform uat_private.wf_invalid('body','Enter the submission text'); end if;
  if cfg->>'submission_kind' in ('file','link') and ids='[]' then perform uat_private.wf_invalid('artifact_ids','Upload a retained evidence file'); end if;
  if (cfg->>'submission_kind'='link' or coalesce(input->>'link','')<>'') and
    (coalesce(input->>'link','') !~* '^https?://[^/[:space:]]+[^[:space:]]*$' or length(input->>'link')>4096) then perform uat_private.wf_invalid('link','Enter an HTTP(S) reference URL'); end if;
  sub:=jsonb_build_object('id',rid,'revision',jsonb_array_length(s->'submissions')+1,'body',input->>'body','link',input->>'link','artifact_ids',ids,'submitted_at',now_at,
    'submitted_by',m.user_id,'due_on',cfg->'work_due','baseline_due_on',p.baseline->'stages'->idx->'work_due',
    'baseline_on_time',now_at<uat_private.wf_cutoff(p.baseline->'stages'->idx->>'work_due',p.config->>'cutoff'),
    'approved_on_time',now_at<uat_private.wf_cutoff(cfg->>'work_due',p.config->>'cutoff'));
  select jsonb_agg(jsonb_build_object('id',r->'id','reviewer_id',r->'reviewer_id','original_reviewer_id',r->'reviewer_id',
    'backup_id',r->'backup_id','status','pending','decision_at',null,'reason',null) order by n) into slots from jsonb_array_elements(cfg->'reviewers') with ordinality as t(r,n);
  rd:=jsonb_build_object('id',round_id,'revision_id',rid,'status','pending','opened_at',now_at,'closed_at',null,'slots',slots);
  s:=s||jsonb_build_object('status','review','rounds',(s->'rounds')||jsonb_build_array(rd),'submissions',(s->'submissions')||jsonb_build_array(sub));
  p.runtime:=jsonb_set(p.runtime,array['stages',idx::text],s);
  update uat_private.workflow_artifact a set submitted=true where ids ? a.id::text;
  info:=jsonb_build_object('stage_id',s->'id','round_id',round_id,'revision_id',rid,'revision',sub->'revision','due_on',sub->'due_on','artifact_ids',ids);
  perform uat_private.wf_event(p.id,m,'submitted',info);
  for x in select * from jsonb_array_elements(p.runtime->'extensions') loop
    if x->>'stage_id'=s->>'id' and x->>'status'='pending' then
      x:=x||jsonb_build_object('status','superseded','decided_at',now_at,'decision_by',m.user_id,'decision_reason','Stage submitted');
      p.runtime:=jsonb_set(p.runtime,array['extensions',i::text],x);
      perform uat_private.wf_event(p.id,m,'extension_superseded',info||jsonb_build_object('extension_id',x->'id','reason','Stage submitted'));
    end if; i:=i+1;
  end loop;
  return p;
end $$;

create function uat_private.wf_review(p uat_private.workflow_project,m public.uat_members,operation text,input jsonb) returns uat_private.workflow_project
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


create function uat_private.wf_extension(p uat_private.workflow_project,m public.uat_members,operation text,input jsonb) returns uat_private.workflow_project
language plpgsql set search_path='' as $$
declare idx int:=(p.runtime->>'current_index')::int; s jsonb:=p.runtime->'stages'->idx; cfg jsonb:=p.plan->'stages'->idx;
  now_at timestamptz:=statement_timestamp(); proposed date:=uat_private.wf_date(input->>'proposed_due_on'); reason text:=uat_private.wf_text(input->'reason');
  x jsonb; n int; change jsonb; i int; field text; old_date text; new_date text; dates jsonb:='[]'; stages_seen text[]:='{}';
  newplan jsonb:=p.plan; checkplan jsonb; affected text[]; verify jsonb; validated jsonb; extra jsonb; target_stage text;
begin
  if coalesce(reason,'')='' then perform uat_private.wf_invalid('reason','Enter a written reason'); end if;
  if operation='request_extension' then
    if cfg->>'assignee_id'<>m.user_id::text then perform uat_private.wf_forbidden(); end if;
    if s->>'status'<>'assigned' or exists(select from jsonb_array_elements(p.runtime->'extensions') old where old->>'stage_id'=s->>'id' and old->>'status'='pending') then perform uat_private.wf_conflict(); end if;
    if proposed is null or proposed<=(cfg->>'work_due')::date then perform uat_private.wf_invalid('proposed_due_on','Choose a date after the approved deadline'); end if;
    x:=jsonb_build_object('id',gen_random_uuid(),'stage_id',s->'id','requester_id',m.user_id,'proposed_due_on',proposed,'reason',reason,'status','pending',
      'requested_at',now_at,'decided_at',null,'decision_by',null,'decision_reason',null,'schedule_version',p.schedule_version,'changes','[]'::jsonb,
      'baseline_due_on',p.baseline->'stages'->idx->'work_due','current_due_on',cfg->'work_due');
    p.runtime:=jsonb_insert(p.runtime,'{extensions,-1}',x,true);
    perform uat_private.wf_event(p.id,m,'extension_requested',x||jsonb_build_object('extension_id',x->'id'));
    return p;
  end if;
  if not uat_private.wf_plans(p,m) then perform uat_private.wf_forbidden(); end if;
  select item,(ord-1)::int into x,n from jsonb_array_elements(p.runtime->'extensions') with ordinality as t(item,ord) where item->>'id'=input->>'extension_id';
  if x is null or x->>'status'<>'pending' or x->>'stage_id'<>s->>'id' or s->>'status'<>'assigned'
    or input->'expected_schedule_version' is distinct from to_jsonb(p.schedule_version) or x->'schedule_version'<>to_jsonb(p.schedule_version) then perform uat_private.wf_conflict(); end if;
  if coalesce(input->>'decision','') not in ('approve','reject') then perform uat_private.wf_invalid('decision','Choose approve or reject'); end if;
  affected:=array[x->>'requester_id'];
  if input->>'decision'='approve' then
    if jsonb_typeof(input->'changes') is distinct from 'array' then perform uat_private.wf_invalid('changes','List each affected milestone explicitly'); end if;
    if jsonb_array_length(input->'changes') not between 1 and 20 then perform uat_private.wf_invalid('changes','List each affected stage once'); end if;
    for change in select * from jsonb_array_elements(input->'changes') loop
      target_stage:=change->>'stage_id';
      select (ord-1)::int into i from jsonb_array_elements(p.plan->'stages') with ordinality as t(stage,ord) where stage->>'id'=target_stage;
      if i is null or i<idx or target_stage=any(stages_seen) then perform uat_private.wf_invalid('changes','Select each affected current or downstream stage once'); end if;
      stages_seen:=array_append(stages_seen,target_stage);
      foreach field in array array['work_due','review_due'] loop
        if not change ? field then continue; end if;
        old_date:=p.plan->'stages'->i->>field; new_date:=change->>field;
        if uat_private.wf_date(new_date) is null then perform uat_private.wf_invalid('changes','Enter a valid ISO milestone date'); end if;
        if new_date=old_date then continue; end if;
        newplan:=jsonb_set(newplan,array['stages',i::text,field],to_jsonb(new_date));
        affected:=array_append(affected,p.plan->'stages'->i->>'assignee_id')||array(select r->>'reviewer_id' from jsonb_array_elements(p.plan->'stages'->i->'reviewers') r);
      end loop;
      if p.plan->'stages'->i is distinct from newplan->'stages'->i then
        dates:=dates||jsonb_build_array(jsonb_build_object('stage_id',target_stage,
          'old_work_due',p.plan->'stages'->i->'work_due','new_work_due',newplan->'stages'->i->'work_due',
          'old_review_due',p.plan->'stages'->i->'review_due','new_review_due',newplan->'stages'->i->'review_due'));
      end if;
    end loop;
    if newplan->'stages'->idx->>'work_due' is distinct from x->>'proposed_due_on' then perform uat_private.wf_invalid('changes','Explicitly confirm the requested stage deadline'); end if;
    if input ? 'delivery_on' and input->>'delivery_on' is distinct from p.plan->>'delivery_on' then
      if input->'confirm_final_change' is distinct from 'true'::jsonb or uat_private.wf_date(input->>'delivery_on') is null then perform uat_private.wf_invalid('delivery_on','Confirm the revised final delivery date'); end if;
      newplan:=jsonb_set(newplan,'{delivery_on}',input->'delivery_on');
    end if;
    -- Validate the actual new schedule including all unchanged dates, never a newly suggested cascade.
    select jsonb_agg(stage||'{"manual_work_due":true,"manual_review_due":true}' order by ord) into validated
      from jsonb_array_elements(newplan->'stages') with ordinality as t(stage,ord);
    checkplan:=jsonb_set(newplan,'{stages}',validated); verify:=uat_private.wf_preview(checkplan,false);
    if verify->'valid'<>'true' then raise exception 'workflow_invalid' using errcode='22023',detail=(verify->'errors')::text; end if;
    x:=x||jsonb_build_object('status','approved','old_delivery_on',p.plan->'delivery_on','new_delivery_on',newplan->'delivery_on');
    p.plan:=newplan; p.schedule_version:=p.schedule_version+1;
  else
    x:=x||'{"status":"rejected"}';
  end if;
  x:=x||jsonb_build_object('decided_at',now_at,'decision_by',m.user_id,'decision_reason',reason,'changes',dates);
  p.runtime:=jsonb_set(p.runtime,array['extensions',n::text],x);
  perform uat_private.wf_event(p.id,m,'extension_'||(x->>'status'),x||jsonb_build_object('extension_id',x->'id','request_reason',x->'reason','reason',reason,
    'notify_ids',to_jsonb(array(select distinct person from unnest(affected) person)),'new_schedule_version',p.schedule_version));
  return p;
end $$;

create function public.uat_workflow_command(target_project uuid,expected_version bigint,action text,payload jsonb,request_id uuid) returns jsonb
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
  update uat_private.workflow_project set config=p.config,plan=p.plan,baseline=p.baseline,runtime=p.runtime,status=p.status,
    version=p.version+1,schedule_version=p.schedule_version,started_at=p.started_at,delivered_at=p.delivered_at,closed_at=p.closed_at where id=p.id;
  return uat_private.wf_command_detail(target_project,input_bytes);
end $$;


create function uat_private.wf_upload(p uat_private.workflow_project,stage uuid,owner_id uuid,m public.uat_members) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(p.status='active' and owner_id=m.user_id and
    p.runtime->'stages'->((p.runtime->>'current_index')::int)->>'status'='assigned' and
    p.plan->'stages'->((p.runtime->>'current_index')::int)->>'id'=stage::text and
    p.plan->'stages'->((p.runtime->>'current_index')::int)->>'assignee_id'=m.user_id::text,false)
$$;
create function uat_private.wf_artifact_visible(a uat_private.workflow_artifact,p uat_private.workflow_project,m public.uat_members) returns boolean
language sql immutable set search_path='' as $$
  select uat_private.wf_access(p,m) and (a.owner_id=m.user_id or uat_private.wf_plans(p,m) or (a.submitted and a.uploaded))
$$;
create function uat_private.wf_metadata(a uat_private.workflow_artifact,p uat_private.workflow_project,m public.uat_members) returns jsonb
language sql immutable set search_path='' as $$
  select (to_jsonb(a)-'submitted')||jsonb_build_object('can_upload',uat_private.wf_upload(p,a.stage_id,a.owner_id,m))
$$;
create function uat_private.wf_mimes() returns text[] language sql immutable set search_path='' as $$
  select array['text/plain','application/pdf','image/jpeg','image/png','image/webp','audio/mpeg','audio/wav','video/mp4','video/webm',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
$$;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values
  ('uat-workflow-artifacts','uat-workflow-artifacts',false,20971520,uat_private.wf_mimes());

create function public.uat_workflow_artifact_reserve(target_project uuid,target_stage uuid,artifact_id uuid,filename text,mime_type text,byte_size bigint,sha256_hex text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); p uat_private.workflow_project; a uat_private.workflow_artifact;
begin
  select * into p from uat_private.workflow_project where id=target_project for update;
  if not found or not uat_private.wf_upload(p,target_stage,m.user_id,m) then perform uat_private.wf_forbidden(); end if;
  if artifact_id is null then perform uat_private.wf_invalid('id','Supply an artifact UUID'); end if;
  if filename is null or length(filename) not between 1 and 255 or filename<>btrim(filename) or filename ~ '[[:cntrl:]/]' or strpos(filename,chr(92))>0
    or filename in ('.','..') then perform uat_private.wf_invalid('filename','Supply a safe filename of 1–255 characters'); end if;
  if mime_type is null or not mime_type=any(uat_private.wf_mimes()) then perform uat_private.wf_invalid('mime_type','Choose a supported evidence file type'); end if;
  if byte_size is null or byte_size not between 1 and 20971520 then perform uat_private.wf_invalid('byte_size','Files must be 1 byte to 20 MiB'); end if;
  if sha256_hex is null or sha256_hex !~ '^[a-f0-9]{64}$' then perform uat_private.wf_invalid('sha256_hex','Supply the SHA-256 digest'); end if;
  insert into uat_private.workflow_artifact(id,project_id,stage_id,owner_id,path,filename,mime_type,byte_size,sha256_hex)
    values(artifact_id,p.id,target_stage,m.user_id,p.id||'/'||artifact_id,filename,mime_type,byte_size,sha256_hex) on conflict do nothing;
  select * into a from uat_private.workflow_artifact where id=artifact_id;
  if a.project_id<>p.id or a.stage_id<>target_stage or a.owner_id<>m.user_id or a.filename<>filename or a.mime_type<>mime_type
    or a.byte_size<>byte_size or a.sha256_hex<>sha256_hex then perform uat_private.wf_conflict(); end if;
  return uat_private.wf_metadata(a,p,m);
end $$;

create function public.uat_workflow_artifact_complete(target_artifact uuid,verified_sha256_hex text,verified_byte_size bigint) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); a uat_private.workflow_artifact; p uat_private.workflow_project;
  worker_key text:=nullif(current_setting('request.headers',true),'')::jsonb->>'x-workflow-storage-key';
begin
  if worker_key is null or not exists(select from uat_private.account_setup_worker w where w.id and w.key_digest=encode(extensions.digest(worker_key,'sha256'),'hex')) then
    perform uat_private.wf_forbidden();
  end if;
  select * into a from uat_private.workflow_artifact where id=target_artifact;
  select * into p from uat_private.workflow_project where id=a.project_id for update;
  if not found or not uat_private.wf_upload(p,a.stage_id,a.owner_id,m) then perform uat_private.wf_forbidden(); end if;
  if a.sha256_hex is distinct from verified_sha256_hex or a.byte_size is distinct from verified_byte_size then perform uat_private.wf_invalid('artifact','Stored bytes differ from the reservation'); end if;
  if not exists(select from storage.objects where bucket_id='uat-workflow-artifacts' and name=a.path) then perform uat_private.wf_invalid('artifact','Stored object is missing'); end if;
  update uat_private.workflow_artifact set uploaded=true where id=a.id returning * into a;
  return uat_private.wf_metadata(a,p,m);
end $$;
create function public.uat_workflow_artifact_read(target_artifact uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); a uat_private.workflow_artifact; p uat_private.workflow_project;
begin
  select * into a from uat_private.workflow_artifact where id=target_artifact;
  select * into p from uat_private.workflow_project where id=a.project_id;
  if not found or not uat_private.wf_artifact_visible(a,p,m) then perform uat_private.wf_forbidden(); end if;
  return uat_private.wf_metadata(a,p,m);
end $$;
create function public.uat_workflow_storage_allowed(bucket text,object_name text,access_mode text) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members; a uat_private.workflow_artifact; p uat_private.workflow_project;
begin
  if bucket is distinct from 'uat-workflow-artifacts' then return false; end if;
  m:=uat_private.require_planner_tab('w');
  select * into a from uat_private.workflow_artifact where path=object_name;
  if not found then return false; end if;
  select * into p from uat_private.workflow_project where id=a.project_id;
  return case access_mode when 'insert' then not a.uploaded and uat_private.wf_upload(p,a.stage_id,a.owner_id,m)
    when 'select' then uat_private.wf_artifact_visible(a,p,m) else false end;
exception when insufficient_privilege or sqlstate 'PT401' then return false;
end $$;
create policy uat_workflow_artifact_insert on storage.objects for insert to authenticated
  with check(bucket_id='uat-workflow-artifacts' and public.uat_workflow_storage_allowed(bucket_id,name,'insert'));
create policy uat_workflow_artifact_select on storage.objects for select to authenticated
  using(bucket_id='uat-workflow-artifacts' and public.uat_workflow_storage_allowed(bucket_id,name,'select'));

-- Only the authenticated API entry points can be called by a client. Keep all internal
-- routines closed even on installations with customized default schema privileges.
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace ns on ns.oid=p.pronamespace
    where ns.nspname='uat_private' and left(p.proname,3)='wf_' loop
    execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
  end loop;
  foreach f in array array[
    'public.uat_workflow_context()'::regprocedure,
    'public.uat_workflow_settings_save(bigint,jsonb,uuid)'::regprocedure,
    'public.uat_workflow_preview(jsonb)'::regprocedure,
    'public.uat_workflow_list(uuid,integer)'::regprocedure,
    'public.uat_workflow_detail(uuid)'::regprocedure,
    'public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure,
    'public.uat_workflow_artifact_reserve(uuid,uuid,uuid,text,text,bigint,text)'::regprocedure,
    'public.uat_workflow_artifact_complete(uuid,text,bigint)'::regprocedure,
    'public.uat_workflow_artifact_read(uuid)'::regprocedure,
    'public.uat_workflow_storage_allowed(text,text,text)'::regprocedure
  ] loop
    execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
    execute format('grant execute on function %s to authenticated',f);
  end loop;
end $$;

