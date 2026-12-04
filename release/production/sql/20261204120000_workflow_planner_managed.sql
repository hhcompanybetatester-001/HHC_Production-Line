-- Source-only candidate: apply after existing PL entitlement and managed provisioning phases.
-- Read-only review and isolated native tests required before any integration.
begin isolation level read committed;
select pg_advisory_xact_lock(hashtextextended('uat_account_control',0));
lock table uat_private.access_provisioning_identity in share row exclusive mode;
lock table uat_private.workflow_planner_entitlement in share row exclusive mode;
do $guard$
begin
  if current_setting('transaction_isolation') is distinct from 'read committed' then
    raise exception 'read committed required' using errcode='25001';
  end if;
  if to_regprocedure('uat_private.access_entitlements(public.uat_members)') is null
     or to_regprocedure('public.uat_access_provisioning_command(text,text,text,text,text)') is null then
    raise exception 'required managed provisioning functions missing';
  end if;
  if (select md5(prosrc) from pg_proc where oid='uat_private.access_entitlements(public.uat_members)'::regprocedure)
       is distinct from '1805f47d83dd5d847356b8f8e0a79565'
     or (select md5(prosrc) from pg_proc where oid='public.uat_access_provisioning_command(text,text,text,text,text)'::regprocedure)
       is distinct from '7596b3f99e51da418e106f2a2a842b72' then
    raise exception 'managed provisioning baseline mismatch';
  end if;
  -- No new EXECUTE grant is installed here. The eventual dedicated PL function
  -- owner must be explicitly reviewed and already have permission.
  if to_regprocedure('hhc_admin.pl_creator_native_request_check(text,bigint,uuid,text,boolean,text,text)') is null
     or to_regprocedure('hhc_admin.pl_creator_authority(text,text,text)') is null then
    raise exception 'central verified authority unavailable' using errcode='55000';
  end if;
  if to_regprocedure('hhc_admin.pl_creator_check_authority(text,text,text)') is null
     or to_regprocedure('auth.uid()') is null or to_regprocedure('auth.jwt()') is null then
    raise exception 'central reconciliation authority unavailable' using errcode='55000';
  end if;
  if not has_function_privilege(current_user,
      'hhc_admin.pl_creator_native_request_check(text,bigint,uuid,text,boolean,text,text)','EXECUTE')
     or not has_function_privilege(current_user,
      'hhc_admin.pl_creator_check_authority(text,text,text)','EXECUTE')
     or not has_function_privilege(current_user,'auth.uid()','EXECUTE')
     or not has_function_privilege(current_user,'auth.jwt()','EXECUTE')
     or not has_schema_privilege(current_user,'auth','USAGE')
     or not has_schema_privilege(current_user,'hhc_admin','USAGE')
     or not has_schema_privilege(current_user,'hhc_admin','CREATE') then
    raise exception 'approved PL function owner or schema privilege unavailable' using errcode='55000';
  end if;
  -- The new SECURITY DEFINER functions are owned by current_user at creation.
  -- Row locking requires SELECT and UPDATE on at least one column per table.
  if not has_table_privilege(current_user,'uat_private.access_provisioning_receipt','SELECT')
     or not has_any_column_privilege(current_user,'uat_private.access_provisioning_receipt','UPDATE')
     or not has_table_privilege(current_user,'uat_private.access_provisioning_audit','SELECT')
     or not has_any_column_privilege(current_user,'uat_private.access_provisioning_audit','UPDATE') then
    raise exception 'PL receipt owner lock privileges unavailable' using errcode='55000';
  end if;
  if exists (select 1 from uat_private.workflow_planner_entitlement e
    join uat_private.access_provisioning_identity i on i.user_id=e.user_id where e.enabled) then
    raise exception 'managed identity already has enabled workflow planner; reconciliation required';
  end if;
end
$guard$;

create or replace function uat_private.access_entitlements(member public.uat_members) returns text[]
language sql volatile set search_path = '' as $$
  select case when member.active and member.deleted_at is null then array_remove(array[
    'access',
    case when member.system_role='co_admin' then 'co_admin' end,
    case when member.planner_role in ('team','admin') then 'planner_access' end,
    case when member.planner_role='admin' then 'planner_admin' end,
    case when member.can_assign_tasks or member.system_role in ('admin','co_admin') then 'assign_tasks' end,
    case when exists (select 1 from uat_private.workflow_planner_entitlement e
      where e.user_id=member.user_id and e.enabled) then 'workflow_planner' end
  ], null) || array(select 'planner_tab_' || code
    from unnest(array['l','c','s','d','w','e','ec','k','tm']) with ordinality tab(code, pos)
    where code = any(member.planner_tabs) order by pos) else '{}'::text[] end
$$;

-- Private entrypoint has NO API/service EXECUTE grant or Worker route. Its
-- owner and verified signed caller bridge must be established separately.
-- The original five-argument connector remains unchanged and does not accept
-- workflow_planner. The fields below come from the locked central request.
create function uat_private.pl_creator_signed_command(
  p_request text, p_dispatch_revision bigint, p_target_subject uuid,
  p_external_subject text, p_enabled boolean, p_expected_version text, p_key text
) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  mapping uat_private.access_provisioning_identity;
  target public.uat_members;
  previous uat_private.access_provisioning_receipt;
  hashed_key text;
  command_hash bytea;
  before_keys text[];
  after_keys text[];
  old_enabled boolean;
  changed boolean;
  adding boolean := p_enabled;
  command_type text := case when p_enabled then 'assign_role' else 'revoke_role' end;
  external_subject text := p_external_subject;
  target_subject uuid := p_target_subject;
  actor_subject uuid;
  expected_version text := p_expected_version;
  idempotency_key text := p_key;
  dispatch_revision bigint := p_dispatch_revision;
  receipt uuid := gen_random_uuid();
  result jsonb;
begin
  if p_request is null or p_request !~ '^access-[0-9a-f]{32}$'
     or p_enabled is null or p_key is distinct from p_request
     or not uat_private.access_valid_subject(external_subject)
     or target_subject is null or dispatch_revision is null or dispatch_revision<1
     or expected_version is null or expected_version collate "C" !~ '^[ -~]{1,80}$' then
    raise exception 'invalid_command' using errcode='PT422';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control',0));

  -- Central checks live signed actor/session, authority, frozen target/person,
  -- approval and exact revision/key; locks must remain held through commit.
  -- These parameters are never evidence of authority by themselves.
  if to_regprocedure('hhc_admin.pl_creator_native_request_check(text,bigint,uuid,text,boolean,text,text)') is null then
    raise exception 'central verified authority unavailable' using errcode='55000';
  end if;
  if not has_function_privilege(current_user,
       'hhc_admin.pl_creator_native_request_check(text,bigint,uuid,text,boolean,text,text)','EXECUTE') then
    raise exception 'central verified authority unavailable' using errcode='55000';
  end if;
  perform hhc_admin.pl_creator_native_request_check(p_request,dispatch_revision,
    target_subject,external_subject,adding,expected_version,idempotency_key);
  -- The central check has verified and locked this actual signed actor/session.
  -- Do not accept actor identity from caller payload or a connector token.
  actor_subject:=auth.uid();
  if actor_subject is null then raise exception 'signed actor unavailable' using errcode='42501'; end if;

  perform 1 from uat_private.access_provisioning_config where id and managed for share;
  if not found then raise exception 'managed mode unavailable' using errcode='PT503'; end if;
  select * into mapping from uat_private.access_provisioning_identity i
    where i.external_subject=p_external_subject for update;
  if not found or mapping.user_id is distinct from target_subject then
    raise exception 'identity_forbidden' using errcode='PT403';
  end if;
  select * into target from public.uat_members m where m.user_id=mapping.user_id for update;
  if not found or target.system_role is distinct from 'user' or target.deleted_at is not null
    or not exists(select 1 from auth.users a where a.id=target.user_id
      and to_jsonb(a)->>'deleted_at' is null for share) then
    raise exception 'identity_forbidden' using errcode='PT403';
  end if;

  hashed_key:=encode(sha256(convert_to(idempotency_key,'UTF8')),'hex');
  command_hash:=sha256(convert_to(jsonb_build_array(command_type,external_subject,
    'workflow_planner',expected_version)::text,'UTF8'));
  select * into previous from uat_private.access_provisioning_receipt r where r.key_digest=hashed_key;
  if found then
    if previous.fingerprint is distinct from command_hash then
      raise exception 'idempotency_conflict' using errcode='PT409';
    end if;
    return previous.result;
  end if;
  if mapping.source_version::text is distinct from expected_version then
    raise exception 'version_conflict' using errcode='PT409';
  end if;
  if adding and (not target.active or target.planner_role not in ('team','admin')
      or not ('w'=any(target.planner_tabs))) then
    raise exception 'planner_target_ineligible' using errcode='PT422';
  end if;

  before_keys:=uat_private.access_entitlements(target);
  select coalesce((select e.enabled from uat_private.workflow_planner_entitlement e
    where e.user_id=target.user_id for update),false) into old_enabled;
  changed:=adding is distinct from old_enabled;
  if changed then
    insert into uat_private.workflow_planner_entitlement(user_id,enabled,source,updated_at)
    values(target.user_id,adding,'managed_access',statement_timestamp())
    on conflict(user_id) do update set enabled=excluded.enabled,
      source=excluded.source,updated_at=excluded.updated_at;
    update uat_private.access_provisioning_identity i
      set source_version=i.source_version+1,updated_at=clock_timestamp()
      where i.user_id=target.user_id returning * into mapping;
  end if;
  select uat_private.access_entitlements(m) into after_keys from public.uat_members m where m.user_id=target.user_id;
  -- Immutable metadata in the existing private receipt supports source-owned
  -- reconciliation without a second grant store or a current-state guess.
  result:=jsonb_build_object('outcome',case when changed then 'applied' else 'already_applied' end,
    'receiptId',receipt,'sourceVersion',mapping.source_version::text,'entitlements',after_keys,'changed',changed,
    'requestId',p_request,'idempotencyKey',idempotency_key,'targetSubject',target_subject,
    'externalSubject',external_subject,'enabled',adding,'expectedSourceVersion',expected_version,
    'actorSubject',actor_subject,'capability','workflow_planner_entitlement.enabled');
  if changed then result:=result||jsonb_build_object('disconnectUserId',target.user_id); end if;
  insert into uat_private.access_provisioning_receipt(key_digest,fingerprint,receipt_id,external_subject,outcome,source_version,result)
    values(hashed_key,command_hash,receipt,external_subject,result->>'outcome',mapping.source_version,result);
  -- audit.actor is the fixed legacy connector label 'hub'; it is not the
  -- signed actor or approver. actorSubject above records the verified actor.
  insert into uat_private.access_provisioning_audit(receipt_id,external_subject,user_id,command_type,entitlement_key,
    before_entitlements,after_entitlements,outcome,source_version)
    values(receipt,external_subject,target.user_id,command_type,'workflow_planner',before_keys,after_keys,
      result->>'outcome',mapping.source_version);
  return result;
end
$$;
revoke all on function uat_private.pl_creator_signed_command(text,bigint,uuid,text,boolean,text,text)
  from public,anon,authenticated,service_role;

-- The central same-transaction wrapper expects this exact private reader.
-- It independently rechecks current reconcile authority and never exposes the
-- source tables; its eventual execute ACL needs separate owner review.
create function hhc_admin.pl_creator_source_receipt(p_request text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  context jsonb;
  source uat_private.access_provisioning_receipt;
  audit uat_private.access_provisioning_audit;
  details jsonb;
  fingerprint bytea;
begin
  if p_request is null or p_request !~ '^access-[0-9a-f]{32}$' then
    raise exception 'invalid source receipt request' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control',0));
  context:=hhc_admin.pl_creator_check_authority('reconcile',p_request,null);
  if context->>'requestId' is distinct from p_request then
    raise exception 'source receipt forbidden' using errcode='42501';
  end if;
  select * into source from uat_private.access_provisioning_receipt r
    where r.key_digest=encode(sha256(convert_to(p_request,'UTF8')),'hex') for share;
  if not found then raise exception 'source receipt unavailable' using errcode='55000'; end if;
  select * into audit from uat_private.access_provisioning_audit a
    where a.receipt_id=source.receipt_id for share;
  if not found then raise exception 'source receipt unavailable' using errcode='55000'; end if;
  details:=source.result;
  if jsonb_typeof(details) is distinct from 'object'
    or details->>'requestId' is distinct from p_request
    or details->>'idempotencyKey' is distinct from p_request
    or details->>'capability' is distinct from 'workflow_planner_entitlement.enabled'
    or details->>'externalSubject' is distinct from source.external_subject
    or details->>'targetSubject' is distinct from audit.user_id::text
    or details->>'receiptId' is distinct from source.receipt_id::text
    or details->>'sourceVersion' is distinct from source.source_version::text
    or source.source_version is distinct from audit.source_version
    or source.outcome is distinct from audit.outcome
    or details->>'outcome' is distinct from source.outcome
    or audit.entitlement_key is distinct from 'workflow_planner'
    or audit.external_subject is distinct from source.external_subject
    or coalesce(details->>'actorSubject','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or jsonb_typeof(details->'enabled') is distinct from 'boolean'
    or (details->>'enabled')::boolean is distinct from (audit.command_type='assign_role')
    or jsonb_typeof(details->'expectedSourceVersion') is distinct from 'string' then
    raise exception 'source receipt mismatch' using errcode='55000';
  end if;
  fingerprint:=sha256(convert_to(jsonb_build_array(audit.command_type,source.external_subject,
    'workflow_planner',details->>'expectedSourceVersion')::text,'UTF8'));
  if source.fingerprint is distinct from fingerprint then
    raise exception 'source receipt mismatch' using errcode='55000';
  end if;
  return jsonb_build_object('verified',true,'receiptLocked',true,'requestId',p_request,
    'idempotencyKey',p_request,'targetSubject',details->>'targetSubject',
    'externalSubject',source.external_subject,'capability','workflow_planner_entitlement.enabled',
    'enabled',(details->>'enabled')::boolean,'expectedSourceVersion',details->>'expectedSourceVersion',
    'outcome',source.outcome,'receiptId',source.receipt_id,'sourceVersion',source.source_version::text);
end
$$;
revoke all on function hhc_admin.pl_creator_source_receipt(text) from public,anon,authenticated,service_role;
-- No grant here. Native authority helper, owner ACL, signed bridge and global
-- lock-order proof remain prerequisites. Observation is a separate operation.
commit;
