-- Hamhang Phase 1 / HHC Project oxqbyzzojmkoytvkafsp.
-- PREPARED ONLY: Fos must confirm this exact Prod SQL before execution.
-- Uses the seven existing confirmed QA Auth accounts; creates no Auth account,
-- password, key, OIDC provider, paid resource, HR flow or test fixture.
-- Run once as the database migration owner; all changes commit together.
begin;

create schema if not exists hhc_hub_private;
revoke all on schema hhc_hub_private from public, anon, authenticated, service_role;

create table if not exists hhc_hub_private.sso_records (
  hash text primary key check (hash ~ '^[A-Za-z0-9_-]{43}$'),
  kind text not null check (kind in ('code','reference')),
  session_id text not null check (char_length(session_id) between 1 and 160),
  expires_at_ms bigint not null check (expires_at_ms between 0 and 9007199254740991),
  payload jsonb not null check (
    jsonb_typeof(payload)='object' and octet_length(payload::text)<=65536
  )
);
create index if not exists hhc_hub_sso_records_session_idx
  on hhc_hub_private.sso_records(session_id);

create table if not exists hhc_hub_private.sso_revocations (
  session_id text primary key check (char_length(session_id) between 1 and 160),
  revoked_until_ms bigint not null check (revoked_until_ms between 0 and 9007199254740991)
);
alter table hhc_hub_private.sso_records enable row level security;
alter table hhc_hub_private.sso_records force row level security;
alter table hhc_hub_private.sso_revocations enable row level security;
alter table hhc_hub_private.sso_revocations force row level security;
revoke all on hhc_hub_private.sso_records, hhc_hub_private.sso_revocations
  from public, anon, authenticated, service_role;

create or replace function hhc_hub_private.valid_sso_record(p_record jsonb,p_code boolean)
returns boolean language plpgsql immutable set search_path=pg_catalog as $fn$
declare
  v_identity jsonb; v_key text; v_limit integer; v_number jsonb; v_value numeric;
begin
  if jsonb_typeof(p_record) is distinct from 'object'
    or octet_length(p_record::text)>65536 then return false; end if;
  v_identity:=p_record->'identity';
  if jsonb_typeof(v_identity) is distinct from 'object' then return false; end if;
  for v_key,v_limit in select * from
    (values ('clientId',64),('callback',2048),('credential',32768)) f(k,n)
  loop
    if jsonb_typeof(p_record->v_key) is distinct from 'string'
      or char_length(p_record->>v_key) not between 1 and v_limit then return false; end if;
  end loop;
  if p_record->>'clientId' !~ '^[a-z][a-z0-9-]{0,63}$' then return false; end if;
  for v_key,v_limit in select * from
    (values ('subjectId',160),('sessionId',160),('issuer',2048),('audience',160)) f(k,n)
  loop
    if jsonb_typeof(v_identity->v_key) is distinct from 'string'
      or char_length(v_identity->>v_key) not between 1 and v_limit then return false; end if;
  end loop;
  if not (v_identity?'kind') or v_identity->>'kind'='employee' then
    if jsonb_typeof(v_identity->'employmentGeneration') is distinct from 'string'
      or char_length(v_identity->>'employmentGeneration') not between 1 and 160
      then return false; end if;
  elsif v_identity->>'kind' in ('qa_maker','qa_checker') then
    -- Preserve the existing adapter shape; this migration grants no QA HR/Admin role.
    if jsonb_typeof(v_identity->'tenantId') is distinct from 'string'
      or jsonb_typeof(v_identity->'personRef') is distinct from 'string'
      or v_identity->>'scope' is distinct from 'qa_six_drafts'
      or jsonb_typeof(v_identity->'registryRevision') is distinct from 'string'
      or char_length(v_identity->>'registryRevision') not between 1 and 200
      or v_identity?'employmentGeneration' then return false; end if;
  else return false;
  end if;
  for v_number in select * from
    (values (p_record->'expiresAt'),(v_identity->'expiresAt'),(v_identity->'familyExpiresAt')) f(n)
  loop
    if jsonb_typeof(v_number) is distinct from 'number' then return false; end if;
    v_value:=v_number::text::numeric;
    if v_value<>trunc(v_value) or v_value not between 0 and 9007199254740991
      then return false; end if;
  end loop;
  if (p_record->>'expiresAt')::numeric>(v_identity->>'expiresAt')::numeric
    or (v_identity->>'expiresAt')::numeric>(v_identity->>'familyExpiresAt')::numeric
    then return false; end if;
  if p_code and (jsonb_typeof(p_record->'challenge') is distinct from 'string'
    or p_record->>'challenge' !~ '^[A-Za-z0-9_-]{43}$') then return false; end if;
  return true;
end
$fn$;
revoke all on function hhc_hub_private.valid_sso_record(jsonb,boolean)
  from public, anon, authenticated, service_role;

create or replace function public.hhc_hub_sso_store(
  p_operation text,p_hash text default null,p_record jsonb default null,
  p_session_id text default null,p_until_ms bigint default null
) returns jsonb language plpgsql volatile security definer
set search_path=pg_catalog as $fn$
declare
  v_now bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
  v_session text; v_expected jsonb; v_reference jsonb;
  v_ref_hash text; v_stored jsonb; v_rows integer;
begin
  if p_operation is null or p_operation not in (
    'insert_code','get_code','discard_code','exchange_code',
    'get_reference','delete_reference','is_family_revoked','revoke_family'
  ) then raise exception 'invalid_store_operation' using errcode='22023'; end if;

  if p_operation in ('is_family_revoked','revoke_family') then
    if p_session_id is null or char_length(p_session_id) not between 1 and 160
      then raise exception 'invalid_store_session' using errcode='22023'; end if;
    if p_operation='is_family_revoked' then
      return to_jsonb(exists(select 1 from hhc_hub_private.sso_revocations r
        where r.session_id=p_session_id and r.revoked_until_ms>v_now));
    end if;
    if p_until_ms is null or p_until_ms not between 0 and 9007199254740991
      then raise exception 'invalid_store_expiry' using errcode='22023'; end if;
    perform pg_advisory_xact_lock(hashtextextended('hhc_hub_sso_store:'||p_session_id,0));
    insert into hhc_hub_private.sso_revocations as r(session_id,revoked_until_ms)
      values(p_session_id,p_until_ms)
      on conflict(session_id) do update
        set revoked_until_ms=greatest(r.revoked_until_ms,excluded.revoked_until_ms);
    delete from hhc_hub_private.sso_records where session_id=p_session_id;
    return 'true'::jsonb;
  end if;

  if p_hash is null or p_hash !~ '^[A-Za-z0-9_-]{43}$'
    then raise exception 'invalid_store_hash' using errcode='22023'; end if;
  if p_operation in ('get_code','get_reference') then
    select r.payload into v_stored from hhc_hub_private.sso_records r
      where r.hash=p_hash
        and r.kind=case when p_operation='get_code' then 'code' else 'reference' end
        and r.expires_at_ms>v_now
        and not exists(select 1 from hhc_hub_private.sso_revocations x
          where x.session_id=r.session_id and x.revoked_until_ms>v_now);
    return coalesce(v_stored,'null'::jsonb);
  end if;
  if p_operation in ('discard_code','delete_reference') then
    delete from hhc_hub_private.sso_records where hash=p_hash
      and kind=case when p_operation='discard_code' then 'code' else 'reference' end;
    return 'true'::jsonb;
  end if;
  if p_operation='insert_code' then
    if not hhc_hub_private.valid_sso_record(p_record,true)
      then raise exception 'invalid_store_record' using errcode='22023'; end if;
    v_session:=p_record#>>'{identity,sessionId}';
  else
    v_expected:=p_record->'expected';
    v_reference:=p_record->'reference';
    v_ref_hash:=p_record->>'refHash';
    if not hhc_hub_private.valid_sso_record(v_expected,true)
      or not hhc_hub_private.valid_sso_record(v_reference,false)
      or v_ref_hash is null or v_ref_hash !~ '^[A-Za-z0-9_-]{43}$'
      then raise exception 'invalid_store_exchange' using errcode='22023'; end if;
    if v_reference->'identity' is distinct from v_expected->'identity'
      or v_reference->'clientId' is distinct from v_expected->'clientId'
      or v_reference->'callback' is distinct from v_expected->'callback'
      or v_reference->'credential' is distinct from v_expected->'credential'
      then return 'false'::jsonb; end if;
    v_session:=v_expected#>>'{identity,sessionId}';
  end if;

  -- Insert, exchange and logout share the same transaction-scoped family lock.
  perform pg_advisory_xact_lock(hashtextextended('hhc_hub_sso_store:'||v_session,0));
  v_now:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
  if exists(select 1 from hhc_hub_private.sso_revocations
    where session_id=v_session and revoked_until_ms>v_now) then return 'false'::jsonb; end if;
  if p_operation='insert_code' then
    if (p_record->>'expiresAt')::bigint<=v_now then return 'false'::jsonb; end if;
    insert into hhc_hub_private.sso_records(hash,kind,session_id,expires_at_ms,payload)
      values(p_hash,'code',v_session,(p_record->>'expiresAt')::bigint,p_record)
      on conflict(hash) do nothing;
    get diagnostics v_rows=row_count;
    return to_jsonb(v_rows=1);
  end if;

  select payload into v_stored from hhc_hub_private.sso_records
    where hash=p_hash and kind='code' and expires_at_ms>v_now for update;
  if v_stored is distinct from v_expected or (v_reference->>'expiresAt')::bigint<=v_now
    then return 'false'::jsonb; end if;
  -- References may outlive the code, but never the embedded identity expiry.
  -- Insert before consumption so a collision cannot burn a valid code.
  insert into hhc_hub_private.sso_records(hash,kind,session_id,expires_at_ms,payload)
    values(v_ref_hash,'reference',v_session,(v_reference->>'expiresAt')::bigint,v_reference)
    on conflict(hash) do nothing;
  get diagnostics v_rows=row_count;
  if v_rows<>1 then return 'false'::jsonb; end if;
  delete from hhc_hub_private.sso_records where hash=p_hash and kind='code';
  return 'true'::jsonb;
end
$fn$;
revoke all on function public.hhc_hub_sso_store(text,text,jsonb,text,bigint)
  from public, anon, authenticated, service_role;
grant execute on function public.hhc_hub_sso_store(text,text,jsonb,text,bigint)
  to service_role;

-- The registry contains only the six operator-approved EXISTING mock subjects.
create table if not exists hhc_hub_private.phase1_employees (
  subject_id uuid primary key references auth.users(id) on delete restrict,
  employee_id text not null unique references hhc_admin.employees(employee_id) on delete restrict,
  phase_role text not null check (
    phase_role in ('planner','plot','graphic','review_lead','participant')
  ),
  admitted_at timestamptz not null default statement_timestamp() check (isfinite(admitted_at)),
  enabled boolean not null default true
);
alter table hhc_hub_private.phase1_employees enable row level security;
alter table hhc_hub_private.phase1_employees force row level security;
revoke all on hhc_hub_private.phase1_employees
  from public, anon, authenticated, service_role;

-- End-user bearer only. Returns the VerifiedIdentity expected by
-- Hub src/hosted-production-entry.ts / src/hosted-sso-broker.ts, or JSON null.
-- Sign in again after initial binding: pre-binding sessions cannot inherit access.
create or replace function public.hhc_hub_sso_current_identity()
returns jsonb language plpgsql stable security definer set search_path='' as $fn$
declare
  actor uuid:=auth.uid(); claims jsonb:=auth.jwt();
  native_session_id uuid; token_expiry timestamptz;
  checked record; generation text; expiry_ms bigint;
begin
  if actor is null or claims->>'sub' is distinct from actor::text
    or claims->>'iss' is distinct from 'https://oxqbyzzojmkoytvkafsp.supabase.co/auth/v1'
    or claims->>'aud' is distinct from 'authenticated'
    or claims->>'role' is distinct from 'authenticated'
    or coalesce(claims->>'session_id','') !~*
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or jsonb_typeof(claims->'exp') is distinct from 'number'
    or coalesce(claims->>'exp','') !~ '^[0-9]{1,12}$'
    then return null; end if;
  native_session_id:=(claims->>'session_id')::uuid;
  token_expiry:=to_timestamp((claims->>'exp')::bigint);
  if token_expiry<=statement_timestamp() then return null; end if;

  select employee.employee_id,employee.revision,binding.bound_at,
    least(token_expiry,coalesce(native_session.not_after,token_expiry)) as expires_at
    into checked
  from hhc_hub_private.phase1_employees admitted
  join hhc_admin.employees employee on employee.employee_id=admitted.employee_id
  join hhc_admin.employee_auth_bindings binding
    on binding.employee_id=admitted.employee_id and binding.auth_subject_id=admitted.subject_id
  join auth.users auth_user on auth_user.id=admitted.subject_id
  join auth.sessions native_session
    on native_session.id=native_session_id and native_session.user_id=admitted.subject_id
  join public.uat_members member on member.user_id=admitted.subject_id
  where admitted.subject_id=actor and admitted.enabled
    and employee.lifecycle_status='active'
    and binding.provider='email'
    and binding.issuer='https://oxqbyzzojmkoytvkafsp.supabase.co/auth/v1'
    and auth_user.email_confirmed_at is not null and auth_user.is_anonymous is false
    and auth_user.deleted_at is null
    and (auth_user.banned_until is null or auth_user.banned_until<=statement_timestamp())
    and member.active and member.deleted_at is null
    and member.planner_role='team' and 'w'=any(member.planner_tabs)
    and native_session.created_at>=greatest(admitted.admitted_at,binding.bound_at,employee.updated_at)
    and native_session.created_at<=statement_timestamp()
    and (native_session.not_after is null or native_session.not_after>statement_timestamp())
    and uat_private.current_account_session(actor)
    and exists(select 1 from auth.identities identity
      where identity.user_id=admitted.subject_id and identity.provider='email'
        and identity.provider_id=binding.provider_subject
        and identity.identity_data->>'sub'=binding.provider_subject);
  if not found or checked.expires_at is null or checked.expires_at<=statement_timestamp()
    then return null; end if;

  -- Native session creation above proves this session belongs to this revision.
  generation:=checked.employee_id||':'||checked.revision::text||':'||
    to_char(checked.bound_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
  expiry_ms:=floor(extract(epoch from checked.expires_at)*1000)::bigint;
  return jsonb_build_object(
    'issuer','https://oxqbyzzojmkoytvkafsp.supabase.co/auth/v1',
    'audience','authenticated','subjectId',actor,'sessionId',native_session_id,
    'expiresAt',expiry_ms,'familyExpiresAt',expiry_ms,
    'employmentGeneration',generation,'issuedGeneration',generation,'currentGeneration',generation
  );
end
$fn$;
revoke all on function public.hhc_hub_sso_current_identity() from public,anon,authenticated,service_role;
grant execute on function public.hhc_hub_sso_current_identity() to authenticated;

-- A narrowly scoped native-Auth path for the six approved Phase-1 accounts.
-- Everyone outside that registry continues through the existing central RPC.
create or replace function public.hhc_admin_hub_current_access()
returns jsonb language plpgsql stable security definer set search_path='' as $fn$
declare
  actor uuid:=auth.uid(); admitted hhc_hub_private.phase1_employees%rowtype;
  current_session jsonb; employee_revision bigint; applications jsonb;
begin
  if actor is null then
    raise exception 'authenticated subject required' using errcode='42501';
  end if;
  select * into admitted from hhc_hub_private.phase1_employees where subject_id=actor;
  if not found then return hhc_admin.hub_current_access_private(); end if;
  current_session:=public.hhc_hub_sso_current_identity();
  select employee.revision into employee_revision from hhc_admin.employees employee
    where employee.employee_id=admitted.employee_id;
  if current_session is null then
    return jsonb_build_object('active',false,'reason','auth_subject_inactive',
      'employeeId',admitted.employee_id,
      'directoryVersion',admitted.employee_id||':'||employee_revision::text,
      'applications','[]'::jsonb);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'applicationId',mapping.application_id,'mappingStatus',mapping.mapping_status
    ) order by mapping.application_id),'[]'::jsonb)
    into applications from hhc_admin.employee_application_identities mapping
    where mapping.employee_id=admitted.employee_id
      and mapping.application_id='production' and mapping.mapping_status<>'disabled';
  return jsonb_build_object('active',true,'reason',null,'employeeId',admitted.employee_id,
    'directoryVersion',admitted.employee_id||':'||employee_revision::text,'applications',applications);
end
$fn$;
revoke all on function public.hhc_admin_hub_current_access() from public,anon,authenticated,service_role;
grant execute on function public.hhc_admin_hub_current_access() to authenticated;

-- One-time, explicit Fos-approved bootstrap. No reusable grant endpoint is exposed.
-- Existing managed mode, provisioning token and membership guards stay in place.
-- The private transaction write marker is the same mechanism used by the
-- installed managed provisioner; only this DB-owner migration can set it here.
do $bootstrap$
declare
  roster constant jsonb := '[
  {
    "email": "qa.743d39b3b05f48048262d1b6ececb677.planner@example.invalid",
    "employeeId": "HHC-QA-P1-PLANNER",
    "role": "planner",
    "name": "QA Planner"
  },
  {
    "email": "qa.743d39b3b05f48048262d1b6ececb677.assignee@example.invalid",
    "employeeId": "HHC-QA-P1-PLOT",
    "role": "plot",
    "name": "QA Plot"
  },
  {
    "email": "qa.319a346e6cfb2e558a03b2c36159b315.graphic@example.invalid",
    "employeeId": "HHC-QA-P1-GRAPHIC",
    "role": "graphic",
    "name": "QA Graphic"
  },
  {
    "email": "qa.743d39b3b05f48048262d1b6ececb677.reviewer@example.invalid",
    "employeeId": "HHC-QA-P1-REVIEW",
    "role": "review_lead",
    "name": "QA Review Lead"
  },
  {
    "email": "qa.d7a7c1b72c7152035935d5ec8b4b89fc.filming@example.invalid",
    "employeeId": "HHC-QA-P1-FILMING",
    "role": "participant",
    "name": "QA Filming"
  },
  {
    "email": "qa.743d39b3b05f48048262d1b6ececb677.editor@example.invalid",
    "employeeId": "HHC-QA-P1-EDITOR",
    "role": "participant",
    "name": "QA Editor"
  },
  {
    "email": "qa.743d39b3b05f48048262d1b6ececb677.outsider@example.invalid",
    "role": "outsider"
  }
]'::jsonb;
  item jsonb; subject uuid; v_provider_subject text; employee text;
  owner_subject uuid; receipt uuid; external_id text; v_source_version bigint;
  existing hhc_hub_private.phase1_employees%rowtype;
  caps text[]; v_result jsonb; v_key_digest text; grant_count integer:=0;
begin
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control',0));
  select b.claimed_user_id into owner_subject
    from hhc_admin.owner_bootstrap b
    join hhc_admin.admin_principals p on p.subject_id=b.claimed_user_id and p.status='active'
    where b.singleton;
  if owner_subject is null then
    raise exception 'existing_active_owner_required' using errcode='55000';
  end if;
  if not exists(select 1 from uat_private.access_provisioning_config where id and managed)
    then raise exception 'expected_managed_provisioning' using errcode='55000'; end if;

  for item in select value from jsonb_array_elements(roster)
  loop
    select u.id,i.provider_id into subject,v_provider_subject
      from auth.users u join auth.identities i on i.user_id=u.id and i.provider='email'
      where lower(u.email)=item->>'email' and u.email_confirmed_at is not null
        and u.is_anonymous is false and u.deleted_at is null
        and (u.banned_until is null or u.banned_until<=statement_timestamp())
        and i.identity_data->>'sub'=i.provider_id;
    if not found then
      raise exception 'approved_mock_identity_missing: %',item->>'email' using errcode='55000';
    end if;

    if item->>'role'='outsider' then
      -- Deliberately leave this existing Auth account unbound and without PL access.
      if exists(select 1 from hhc_admin.employee_auth_bindings where auth_subject_id=subject)
        or exists(select 1 from hhc_hub_private.phase1_employees where subject_id=subject)
        or exists(select 1 from public.uat_members where user_id=subject and active)
        or exists(select 1 from uat_private.workflow_planner_entitlement where user_id=subject and enabled)
        then raise exception 'outsider_already_has_access' using errcode='55000'; end if;
      continue;
    end if;

    employee:=item->>'employeeId';
    select * into existing from hhc_hub_private.phase1_employees where subject_id=subject;
    if found then
      -- Exact retry leaves every immutable binding and its admission timestamp intact.
      if existing.employee_id is distinct from employee
        or existing.phase_role is distinct from item->>'role' or not existing.enabled
        or not exists(select 1 from hhc_admin.employees e
          join hhc_admin.employee_auth_bindings b on b.employee_id=e.employee_id
          where e.employee_id=employee and e.lifecycle_status='active'
            and b.auth_subject_id=subject and b.provider='email'
            and b.provider_subject=v_provider_subject
            and b.issuer='https://oxqbyzzojmkoytvkafsp.supabase.co/auth/v1')
        or not exists(select 1 from public.uat_members m
          where m.user_id=subject and m.active and m.deleted_at is null
            and m.system_role='user' and m.planner_role='team' and 'w'=any(m.planner_tabs))
        or exists(select 1 from uat_private.workflow_planner_entitlement e
          where e.user_id=subject and e.enabled) is distinct from (item->>'role'='planner')
        or not exists(select 1 from uat_private.access_provisioning_identity i
          join hhc_admin.employee_application_identities a on a.external_subject=i.external_subject
          where i.user_id=subject and a.employee_id=employee and a.application_id='production'
            and a.mapping_status='active')
        then raise exception 'existing_mock_binding_changed: %',employee using errcode='55000'; end if;
      grant_count:=grant_count+1;
      continue;
    end if;

    -- The read-only baseline was 0/6. Refuse to overwrite someone else's new work.
    if exists(select 1 from hhc_admin.employees where employee_id=employee)
      or exists(select 1 from hhc_admin.employee_auth_bindings where auth_subject_id=subject)
      or exists(select 1 from public.uat_members where user_id=subject)
      then raise exception 'mock_target_changed_since_readback: %',employee using errcode='55000'; end if;

    insert into hhc_admin.employees(employee_id,display_name,department)
      values(employee,item->>'name','QA Phase 1');
    insert into hhc_admin.employee_auth_bindings(
      employee_id,auth_subject_id,provider,provider_subject,issuer,bound_by
    ) values(employee,subject,'email',v_provider_subject,
      'https://oxqbyzzojmkoytvkafsp.supabase.co/auth/v1',owner_subject);

    insert into public.uat_members(
      user_id,full_name,department,active,system_role,planner_role,
      planner_tabs,planner_person_id,can_assign_tasks
    ) values(subject,item->>'name','QA Phase 1',false,'user','none','{}'::text[],null,false);
    external_id:='phase1-'||subject::text;
    insert into uat_private.access_provisioning_identity(external_subject,user_id)
      values(external_id,subject);

    insert into uat_private.access_provisioning_write(transaction_id,user_id)
      values(pg_current_xact_id(),subject);
    update public.uat_members
      set active=true,planner_role='team',planner_tabs=array['w']::text[]
      where user_id=subject;
    delete from uat_private.access_provisioning_write where transaction_id=pg_current_xact_id();

    if item->>'role'='planner' then
      insert into uat_private.workflow_planner_entitlement(user_id,enabled,source)
        values(subject,true,'phase1_fos_approved');
    end if;
    update uat_private.access_provisioning_identity i
      set source_version=i.source_version+1,updated_at=clock_timestamp()
      where i.user_id=subject returning i.source_version into v_source_version;
    select uat_private.access_entitlements(m) into caps from public.uat_members m where m.user_id=subject;
    if item->>'role'='planner' and not ('workflow_planner'=any(caps)) then
      caps:=array_append(caps,'workflow_planner');
    end if;

    receipt:=gen_random_uuid();
    v_key_digest:=encode(sha256(convert_to('phase1_mock_bootstrap_v1:'||subject::text,'UTF8')),'hex');
    v_result:=jsonb_build_object(
      'outcome','applied','receiptId',receipt,'sourceVersion',v_source_version::text,
      'entitlements',caps,'changed',true,'operation','phase1_mock_bootstrap'
    );
    insert into uat_private.access_provisioning_receipt(
      key_digest,fingerprint,receipt_id,external_subject,outcome,source_version,result
    ) values(v_key_digest,sha256(convert_to(jsonb_build_array(
      'assign_role',external_id,'phase1_production','1')::text,'UTF8')),
      receipt,external_id,'applied',v_source_version,v_result);
    insert into uat_private.access_provisioning_audit(
      receipt_id,external_subject,user_id,command_type,entitlement_key,
      before_entitlements,after_entitlements,outcome,source_version
    ) values(receipt,external_id,subject,'assign_role','phase1_production',
      '{}'::text[],caps,'applied',v_source_version);

    insert into hhc_admin.employee_application_identities(
      employee_id,application_id,external_subject,binding_receipt_id,source_version,mapping_status
    ) values(employee,'production',external_id,receipt::text,v_source_version::text,'active');
    insert into hhc_hub_private.phase1_employees(subject_id,employee_id,phase_role)
      values(subject,employee,item->>'role');
    insert into hhc_admin.audit_events(event_type,employee_id,application_id,evidence)
      values('phase1.mock_membership_bound',employee,'production',jsonb_build_object(
        'execution','Fos-approved database-owner migration','authSubject',subject,
        'receiptId',receipt,'phaseRole',item->>'role','entitlements',caps
      ));
    grant_count:=grant_count+1;
  end loop;
  if grant_count<>6 then raise exception 'expected_six_mock_members' using errcode='55000'; end if;
end
$bootstrap$;

notify pgrst,'reload schema';
commit;

-- Readback is data/ACL evidence only. The final DoD still uses real fresh logins.
select r.employee_id,r.phase_role,m.active,m.system_role,m.planner_role,m.planner_tabs,
  exists(select 1 from uat_private.workflow_planner_entitlement p
    where p.user_id=r.subject_id and p.enabled) as can_create_projects,
  a.mapping_status as production_mapping
from hhc_hub_private.phase1_employees r
join public.uat_members m on m.user_id=r.subject_id
join hhc_admin.employee_application_identities a
  on a.employee_id=r.employee_id and a.application_id='production'
order by r.employee_id;
select 'outsider' as role,
  exists(select 1 from public.uat_members m where m.user_id=u.id and m.active) as has_pl_access,
  exists(select 1 from hhc_admin.employee_auth_bindings b where b.auth_subject_id=u.id) as employee_bound
from auth.users u
where u.email='qa.743d39b3b05f48048262d1b6ececb677.outsider@example.invalid';
