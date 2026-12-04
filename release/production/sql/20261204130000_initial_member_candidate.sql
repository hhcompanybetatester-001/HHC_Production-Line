-- PROVISIONAL SOURCE CANDIDATE ONLY. Do not install or expose until the central
-- verifier bytes, returned facts, owner, locks and PL execution authority are
-- pinned together and independently reviewed. No API grants are made here.
begin;

create table uat_private.pl_initial_member_receipt (
  request_id uuid primary key,
  receipt_id uuid not null unique,
  subject_id uuid not null unique,
  employee_id text collate "C" not null unique check (length(employee_id) between 1 and 160),
  tenant_id uuid not null,
  hr_employee_id uuid not null,
  external_subject text collate "C" not null unique check (uat_private.access_valid_subject(external_subject)),
  source_receipt_id uuid not null unique,
  approval_version bigint not null check (approval_version > 0),
  mapping_source_version bigint not null check (mapping_source_version > 0),
  created_at timestamptz not null default clock_timestamp(),
  unique(tenant_id,hr_employee_id)
);
alter table uat_private.pl_initial_member_receipt enable row level security;
alter table uat_private.pl_initial_member_receipt force row level security;
revoke all on uat_private.pl_initial_member_receipt from public, anon, authenticated, service_role;
create trigger immutable_pl_initial_member_receipt
  before update or delete or truncate on uat_private.pl_initial_member_receipt
  for each statement execute function uat_private.access_immutable_record();

-- This provisional consumer trusts only the central owner's target-specific
-- verifier; no browser-supplied target, identity, roster or approval is used.
-- The central verifier must lock all authority and lifecycle facts through the
-- transaction, check the signed caller, and have reviewed owner/ACL. Merely
-- having a function with this name is not enough to authorize a release.
create function uat_private.pl_initial_member(p_request uuid) returns jsonb
language plpgsql volatile security invoker set search_path = '' as $$
declare
  facts jsonb; target uuid; employee text; source_receipt uuid; approved_version bigint;
  display_name text; department_name text; connector text; tenant uuid; hr_employee uuid;
  source_version bigint; existing_member public.uat_members;
  mapping uat_private.access_provisioning_identity; prior uat_private.pl_initial_member_receipt;
  receipt uuid; result jsonb;
begin
  if p_request is null or auth.uid() is null then
    raise exception 'onboarding_forbidden' using errcode = '42501';
  end if;
  -- Match existing PL access and managed-Creator writers. The central owner
  -- must confirm global lock order before this provisional source is used.
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control',0));
  if to_regprocedure('hhc_admin.pl_initial_member_context(uuid)') is null then
    raise exception 'authority_unavailable' using errcode = '55000';
  end if;
  if not has_function_privilege(current_user,'hhc_admin.pl_initial_member_context(uuid)','EXECUTE') then
    raise exception 'authority_unavailable' using errcode = '55000';
  end if;
  execute 'select hhc_admin.pl_initial_member_context($1)' into facts using p_request;
  if jsonb_typeof(facts) is distinct from 'object' then
    raise exception 'onboarding_forbidden' using errcode = '42501';
  end if;
  if exists(select 1 from jsonb_object_keys(facts) k where k not in
       ('state','requestId','receiptId','proposalVersion','sourceVersion','subjectId','employeeId',
        'tenantId','hrEmployeeId','directoryVersion','employmentState','bindingStatus','displayName','department'))
     or facts->>'requestId' is distinct from p_request::text
     or facts->>'state' is distinct from 'approved'
     or facts->>'bindingStatus' is distinct from 'bound'
     or facts->>'employmentState' is distinct from 'active'
     or jsonb_typeof(facts->'subjectId') is distinct from 'string'
     or jsonb_typeof(facts->'employeeId') is distinct from 'string'
     or jsonb_typeof(facts->'receiptId') is distinct from 'string'
     or jsonb_typeof(facts->'proposalVersion') is distinct from 'number'
     or jsonb_typeof(facts->'sourceVersion') is distinct from 'number'
     or jsonb_typeof(facts->'tenantId') is distinct from 'string'
     or jsonb_typeof(facts->'hrEmployeeId') is distinct from 'string'
     or jsonb_typeof(facts->'directoryVersion') is distinct from 'string'
     or jsonb_typeof(facts->'displayName') is distinct from 'string'
     or jsonb_typeof(facts->'department') is distinct from 'string' then
    raise exception 'onboarding_forbidden' using errcode = '42501';
  end if;
  begin
    target := (facts->>'subjectId')::uuid;
    employee := facts->>'employeeId';
    source_receipt := (facts->>'receiptId')::uuid;
    approved_version := (facts->>'proposalVersion')::bigint;
    source_version := (facts->>'sourceVersion')::bigint;
    tenant := (facts->>'tenantId')::uuid; hr_employee := (facts->>'hrEmployeeId')::uuid;
    display_name := facts->>'displayName'; department_name := facts->>'department';
  exception when invalid_text_representation or numeric_value_out_of_range then
    raise exception 'onboarding_forbidden' using errcode = '42501';
  end;
  if target is null or target=auth.uid() or source_receipt is null or tenant is null or hr_employee is null
     or approved_version < 1 or approved_version>=9007199254740991 or source_version<>approved_version+1
     or length(employee) not between 1 and 160 or employee <> btrim(employee)
     or length(facts->>'directoryVersion') not between 1 and 240
     or length(display_name) not between 1 and 200 or btrim(display_name)=''
     or length(department_name) not between 1 and 120 or btrim(department_name)='' then
    raise exception 'onboarding_forbidden' using errcode = '42501';
  end if;
  perform 1 from uat_private.access_provisioning_config where id and managed for share;
  if not found then raise exception 'managed_mode_unavailable' using errcode = '55000'; end if;
  select * into prior from uat_private.pl_initial_member_receipt where request_id=p_request for share;
  if found then
    if (prior.subject_id,prior.employee_id,prior.tenant_id,prior.hr_employee_id,prior.source_receipt_id,prior.approval_version)
       is distinct from (target,employee,tenant,hr_employee,source_receipt,approved_version)
       or not exists(select 1 from uat_private.access_provisioning_identity i
         where i.user_id=target and i.external_subject=prior.external_subject) then
      raise exception 'onboarding_conflict' using errcode = '23505';
    end if;
    return jsonb_build_object('requestId',p_request,'receiptId',prior.receipt_id,
      'externalSubject',prior.external_subject,'sourceVersion',prior.mapping_source_version::text);
  end if;
  if exists(select 1 from uat_private.pl_initial_member_receipt
       where subject_id=target or employee_id=employee or source_receipt_id=source_receipt
          or (tenant_id=tenant and hr_employee_id=hr_employee)) then
    raise exception 'onboarding_conflict' using errcode = '23505';
  end if;
  perform 1 from auth.users where id=target and deleted_at is null for share;
  if not found then raise exception 'onboarding_forbidden' using errcode = '42501'; end if;
  select * into existing_member from public.uat_members where user_id=target for update;
  if found then
    select * into mapping from uat_private.access_provisioning_identity where user_id=target for update;
    if not found or existing_member.active is distinct from false or existing_member.deleted_at is not null
       or existing_member.system_role is distinct from 'user' or existing_member.planner_role is distinct from 'none'
       or existing_member.cash_role is distinct from 'none' or cardinality(existing_member.planner_tabs) is distinct from 0
       or existing_member.can_assign_tasks is distinct from false
       or existing_member.planner_person_id is null
       or existing_member.planner_person_id collate "C" !~ '^[A-Za-z0-9_-]{1,100}$'
       or exists(select 1 from uat_private.workflow_planner_entitlement e where e.user_id=target) then
      raise exception 'onboarding_conflict' using errcode = '23505';
    end if;
    connector:=mapping.external_subject;
  else
    if exists(select 1 from uat_private.access_provisioning_identity where user_id=target)
       or exists(select 1 from uat_private.workflow_planner_entitlement e where e.user_id=target) then
      raise exception 'onboarding_conflict' using errcode = '23505';
    end if;
    connector:=encode(extensions.gen_random_bytes(32),'hex');
    if exists(select 1 from uat_private.access_provisioning_identity where external_subject=connector) then
      raise exception 'onboarding_conflict' using errcode = '23505';
    end if;
    insert into public.uat_members(user_id,full_name,department,active,system_role,planner_role,
      planner_tabs,planner_person_id,can_assign_tasks,cash_role)
    values(target,display_name,department_name,false,'user','none',array[]::text[],null,false,'none');
    insert into uat_private.access_provisioning_identity(external_subject,user_id) values(connector,target)
      returning * into mapping;
    select * into strict existing_member from public.uat_members where user_id=target;
    if existing_member.active is distinct from false or existing_member.system_role is distinct from 'user'
       or existing_member.planner_role is distinct from 'none' or existing_member.cash_role is distinct from 'none'
       or cardinality(existing_member.planner_tabs) is distinct from 0 or existing_member.can_assign_tasks is distinct from false
       or existing_member.planner_person_id is null
       or existing_member.planner_person_id collate "C" !~ '^[A-Za-z0-9_-]{1,100}$'
       or cardinality(uat_private.access_entitlements(existing_member))<>0 then
      raise exception 'onboarding_conflict' using errcode = '23505';
    end if;
  end if;
  receipt:=gen_random_uuid();
  insert into uat_private.pl_initial_member_receipt(request_id,receipt_id,subject_id,employee_id,tenant_id,hr_employee_id,
    external_subject,source_receipt_id,approval_version,mapping_source_version)
  values(p_request,receipt,target,employee,tenant,hr_employee,connector,source_receipt,approved_version,mapping.source_version);
  result:=jsonb_build_object('requestId',p_request,'receiptId',receipt,
    'externalSubject',connector,'sourceVersion',mapping.source_version::text);
  return result;
end
$$;
revoke all on function uat_private.pl_initial_member(uuid)
  from public, anon, authenticated, service_role;

commit;
