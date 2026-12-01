begin;
-- A separate, explicitly enabled integration. Existing installations remain unmanaged.
create table uat_private.access_provisioning_config (
  id boolean primary key default true check (id),
  managed boolean not null default false,
  token_digest text check (token_digest collate "C" ~ '^[0-9a-f]{64}$')
);
insert into uat_private.access_provisioning_config(id) values(true);

create function uat_private.access_valid_subject(subject text) returns boolean
language sql immutable set search_path = '' as $$
  -- Match the service contract's Unicode Cc and ECMAScript trim set independent of database locale.
  select subject is not null and char_length(subject) between 1 and 160 and subject not in ('.','..')
     and subject collate "C" !~ U&'[/\0001-\001F\007F-\009F]'
     and subject = btrim(subject, U&' \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
$$;

create table uat_private.access_provisioning_identity (
  external_subject text collate "C" primary key check (uat_private.access_valid_subject(external_subject)),
  user_id uuid not null unique references public.uat_members(user_id),
  source_version bigint not null default 1 check (source_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table uat_private.access_provisioning_receipt (
  key_digest text primary key check (key_digest collate "C" ~ '^[0-9a-f]{64}$'),
  fingerprint bytea not null,
  receipt_id uuid not null unique,
  external_subject text not null references uat_private.access_provisioning_identity,
  outcome text not null check (outcome in ('applied','already_applied')),
  source_version bigint not null,
  result jsonb not null,
  created_at timestamptz not null default now()
);
create table uat_private.access_provisioning_audit (
  receipt_id uuid primary key references uat_private.access_provisioning_receipt(receipt_id),
  external_subject text not null references uat_private.access_provisioning_identity,
  user_id uuid not null,
  actor text not null default 'hub' check (actor = 'hub'),
  command_type text not null check (command_type in ('assign_role','revoke_role')),
  entitlement_key text not null,
  before_entitlements text[] not null,
  after_entitlements text[] not null,
  outcome text not null check (outcome in ('applied','already_applied')),
  source_version bigint not null,
  created_at timestamptz not null default now()
);
-- Private write authority for the duration of one member UPDATE. A client-set GUC cannot authorize it.
create table uat_private.access_provisioning_write (
  transaction_id xid8 primary key,
  user_id uuid not null
);
revoke all on uat_private.access_provisioning_config, uat_private.access_provisioning_identity,
  uat_private.access_provisioning_receipt, uat_private.access_provisioning_audit, uat_private.access_provisioning_write
from public, anon, authenticated, service_role;

create function uat_private.access_validate_mapping() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and (new.external_subject, new.user_id) is distinct from (old.external_subject, old.user_id) then
    raise exception 'identity_immutable' using errcode = 'PT403';
  end if;
  if not exists (select 1 from public.uat_members m join auth.users a on a.id=m.user_id
    where m.user_id=new.user_id and m.system_role <> 'admin' and m.deleted_at is null
      and to_jsonb(a)->>'deleted_at' is null for share of m,a) then
    raise exception 'identity_forbidden' using errcode = 'PT403';
  end if;
  return new;
end
$$;
create trigger validate_access_mapping before insert or update of external_subject,user_id
  on uat_private.access_provisioning_identity for each row execute function uat_private.access_validate_mapping();

create function uat_private.access_immutable_record() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'immutable_provisioning_record' using errcode = 'PT403';
end
$$;
create trigger immutable_access_audit before update or delete or truncate on uat_private.access_provisioning_audit
  for each statement execute function uat_private.access_immutable_record();
create trigger immutable_access_receipt before update or delete or truncate on uat_private.access_provisioning_receipt
  for each statement execute function uat_private.access_immutable_record();

create function uat_private.access_require_token() returns void
language plpgsql stable set search_path = '' as $$
declare
  config uat_private.access_provisioning_config;
  supplied text;
begin
  select * into config from uat_private.access_provisioning_config where id;
  if config.managed is not true or config.token_digest is null then
    raise exception 'access_provisioning_unavailable' using errcode = 'PT503';
  end if;
  supplied := nullif(current_setting('request.headers',true),'')::jsonb->>'x-access-provisioning-token';
  if nullif(supplied,'') is null or sha256(convert_to(supplied,'UTF8')) <> decode(config.token_digest,'hex') then
    raise exception 'identity_forbidden' using errcode = 'PT403';
  end if;
end
$$;

create function uat_private.access_entitlements(member public.uat_members) returns text[]
language sql immutable set search_path = '' as $$
  select case when member.active and member.deleted_at is null then array_remove(array[
    'access',
    case when member.system_role='co_admin' then 'co_admin' end,
    case when member.planner_role in ('team','admin') then 'planner_access' end,
    case when member.planner_role='admin' then 'planner_admin' end,
    case when member.can_assign_tasks or member.system_role in ('admin','co_admin') then 'assign_tasks' end
  ], null) || array(select 'planner_tab_' || code
    from unnest(array['l','c','s','d','w','e','ec','k','tm']) with ordinality tab(code, pos)
    where code = any(member.planner_tabs) order by pos) else '{}'::text[] end
$$;

create function public.uat_access_provisioning_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform uat_private.access_require_token();
  return jsonb_build_object('managed',true);
end
$$;

create function public.uat_access_provisioning_identity(external_subject text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  result jsonb;
  protected boolean;
begin
  perform uat_private.access_require_token();
  if not uat_private.access_valid_subject($1) then
    raise exception 'invalid_external_subject' using errcode = 'PT422';
  end if;
  select jsonb_build_object('outcome','applied','entitlements',case
      when to_jsonb(a)->>'deleted_at' is not null then '{}'::text[]
      else uat_private.access_entitlements(m) end,
      'sourceVersion',i.source_version::text),
    m.system_role='admin'
    into result, protected
    from uat_private.access_provisioning_identity i join public.uat_members m using(user_id)
    join auth.users a on a.id=m.user_id where i.external_subject=$1;
  if not found then raise exception 'identity_not_found' using errcode = 'PT404'; end if;
  if protected then raise exception 'identity_forbidden' using errcode = 'PT403'; end if;
  return result;
end
$$;

create function uat_private.access_require_unmanaged() returns void
language plpgsql stable set search_path = '' as $$
begin
  if not exists(select 1 from uat_private.access_provisioning_config where id and not managed) then
    raise exception 'access_managed_by_hub' using errcode = 'PT403';
  end if;
end
$$;
create function uat_private.access_guard_member() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- A trusted source may create only a dormant, unprivileged membership while
  -- managed mode is active. Every entitlement still requires a Hub command.
  if tg_op = 'INSERT' and not new.active and new.deleted_at is null
      and new.system_role = 'user' and new.planner_role = 'none'
      and cardinality(new.planner_tabs) = 0 and not new.can_assign_tasks then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if (old.user_id,old.active,old.deleted_at,old.system_role,old.planner_role,old.planner_tabs,old.planner_person_id,old.can_assign_tasks)
      is not distinct from
      (new.user_id,new.active,new.deleted_at,new.system_role,new.planner_role,new.planner_tabs,new.planner_person_id,new.can_assign_tasks)
      then return new; end if;
    if exists (select 1 from uat_private.access_provisioning_write w
      where w.transaction_id=pg_current_xact_id() and w.user_id=new.user_id) then return new; end if;
  end if;
  perform uat_private.access_require_unmanaged();
  if tg_op='DELETE' then return old; end if;
  return new;
end
$$;
-- Run after the existing BEFORE triggers, including the source directory binding normalizer.
create trigger zz_access_guard_member before insert or update or delete on public.uat_members
  for each row execute function uat_private.access_guard_member();

-- Deny even idempotent human access requests. Keep legacy validation for unmanaged installations
-- and preserve ordinary profile edits that do not request any access fields.
alter function public.uat_admin_update_user(uuid,jsonb) rename to access_legacy_update_user;
alter function public.access_legacy_update_user(uuid,jsonb) set schema uat_private;
create function public.uat_admin_update_user(target_id uuid, changes jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if changes ?| array['system_role','status','planner_role','planner_tabs','planner_person_id','can_assign_tasks'] then
    perform uat_private.access_require_unmanaged();
  end if;
  return uat_private.access_legacy_update_user(target_id,changes);
end
$$;
alter function public.uat_admin_bulk_planner_access(uuid[],text,text[]) set schema uat_private;
create function public.uat_admin_bulk_planner_access(target_ids uuid[], access_action text, requested_tabs text[] default array[]::text[])
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform uat_private.access_require_unmanaged();
  return uat_private.uat_admin_bulk_planner_access(target_ids,access_action,requested_tabs);
end
$$;
alter function public.uat_account_creation_check(text) set schema uat_private;
create function public.uat_account_creation_check(requested_username text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  perform uat_private.access_require_unmanaged();
  return uat_private.uat_account_creation_check(requested_username);
end
$$;


create function public.uat_access_provisioning_command(command_type text, external_subject text,
  entitlement_key text, expected_version text, idempotency_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  target public.uat_members;
  mapping uat_private.access_provisioning_identity;
  previous uat_private.access_provisioning_receipt;
  hashed_key text;
  command_hash bytea;
  before_keys text[];
  after_keys text[];
  tab_code text;
  adding boolean := command_type='assign_role';
  changed boolean;
  outcome text;
  receipt uuid := gen_random_uuid();
  result jsonb;
begin
  perform uat_private.access_require_token();
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control',0));
  perform 1 from uat_private.access_provisioning_config where id for share;
  perform uat_private.access_require_token();
  if not uat_private.access_valid_subject(external_subject) or command_type is null or
    command_type not in ('assign_role','revoke_role') or entitlement_key is null or
    entitlement_key not in ('access','co_admin','planner_access','planner_admin','assign_tasks',
      'planner_tab_l','planner_tab_c','planner_tab_s','planner_tab_d','planner_tab_w','planner_tab_e','planner_tab_ec','planner_tab_k','planner_tab_tm')
    or expected_version is null or expected_version collate "C" !~ '^[ -~]{1,80}$'
    or idempotency_key is null or idempotency_key collate "C" !~ '^[A-Za-z0-9._:-]{16,128}$' then
    raise exception 'invalid_command' using errcode = 'PT422';
  end if;

  hashed_key := encode(sha256(convert_to(idempotency_key,'UTF8')),'hex');
  command_hash := sha256(convert_to(jsonb_build_array(command_type, external_subject, entitlement_key, expected_version)::text,'UTF8'));
  select * into previous from uat_private.access_provisioning_receipt r where r.key_digest=hashed_key;
  if found then
    if previous.fingerprint <> command_hash then raise exception 'idempotency_conflict' using errcode='PT409'; end if;
    return previous.result;
  end if;
  select * into mapping from uat_private.access_provisioning_identity i where i.external_subject=$2 for update;
  if not found then raise exception 'identity_not_found' using errcode='PT404'; end if;
  select * into strict target from public.uat_members m where m.user_id=mapping.user_id for update;
  if target.system_role='admin' or target.deleted_at is not null or not exists(
    select 1 from auth.users a where a.id=target.user_id and to_jsonb(a)->>'deleted_at' is null for share
  ) then raise exception 'identity_forbidden' using errcode='PT403'; end if;
  if mapping.source_version::text <> expected_version then raise exception 'version_conflict' using errcode='PT409'; end if;

  before_keys := uat_private.access_entitlements(target);
  if not adding and ((entitlement_key='planner_access' and target.planner_role='admin') or
    (entitlement_key='assign_tasks' and target.system_role='co_admin')) then
    raise exception 'entitlement_inherited' using errcode='PT422';
  end if;
  if adding and entitlement_key in ('planner_access','planner_admin') and
    (target.planner_person_id is null or target.planner_person_id collate "C" !~ '^[A-Za-z0-9_-]{1,100}$') then
    raise exception 'planner_person_required' using errcode='PT422';
  end if;
  if adding <> (entitlement_key = any(before_keys)) then
    if adding and entitlement_key in ('access','planner_access','planner_admin') and exists (
      select 1 from public.uat_members other where other.user_id <> target.user_id and other.active
      and other.planner_person_id=target.planner_person_id
    ) then raise exception 'account_person_taken' using errcode='PT409'; end if;
    insert into uat_private.access_provisioning_write(transaction_id,user_id) values(pg_current_xact_id(),target.user_id);
    case entitlement_key
      when 'access' then
        update public.uat_members set active=adding where user_id=target.user_id;
      when 'co_admin' then
        update public.uat_members set system_role=case when adding then 'co_admin' else 'user' end where user_id=target.user_id;
      when 'planner_access' then
        update public.uat_members set planner_role=case when adding then 'team' else 'none' end where user_id=target.user_id;
      when 'planner_admin' then
        update public.uat_members set planner_role=case when adding then 'admin' else 'team' end where user_id=target.user_id;
      when 'assign_tasks' then
        update public.uat_members set can_assign_tasks=adding where user_id=target.user_id;
      else
        tab_code := substr(entitlement_key,13);
        update public.uat_members set planner_tabs=case when adding then array_append(planner_tabs,tab_code)
          else array_remove(planner_tabs,tab_code) end where user_id=target.user_id;
    end case;
    delete from uat_private.access_provisioning_write where transaction_id=pg_current_xact_id();
  end if;
  select uat_private.access_entitlements(m) into after_keys from public.uat_members m where m.user_id=target.user_id;
  changed := after_keys <> before_keys;
  outcome := case when changed then 'applied' else 'already_applied' end;
  if changed then
    update uat_private.access_provisioning_identity i set source_version=i.source_version+1, updated_at=clock_timestamp()
      where i.user_id=target.user_id returning * into mapping;
  end if;
  result := jsonb_build_object('outcome',outcome,'receiptId',receipt,'sourceVersion',mapping.source_version::text,
    'entitlements',after_keys,'changed',changed);
  if changed then result := result || jsonb_build_object('disconnectUserId',target.user_id); end if;
  insert into uat_private.access_provisioning_receipt(key_digest,fingerprint,receipt_id,external_subject,outcome,source_version,result)
    values(hashed_key,command_hash,receipt,external_subject,outcome,mapping.source_version,result);
  insert into uat_private.access_provisioning_audit(receipt_id,external_subject,user_id,command_type,entitlement_key,
    before_entitlements,after_entitlements,outcome,source_version)
    values(receipt,external_subject,target.user_id,command_type,entitlement_key,before_keys,after_keys,outcome,mapping.source_version);
  return result;
end
$$;

revoke all on function uat_private.access_valid_subject(text), uat_private.access_validate_mapping(),
  uat_private.access_immutable_record(), uat_private.access_require_token(), uat_private.access_entitlements(public.uat_members),
  uat_private.access_require_unmanaged(), uat_private.access_guard_member(), uat_private.access_legacy_update_user(uuid,jsonb),
  uat_private.uat_admin_bulk_planner_access(uuid[],text,text[]), uat_private.uat_account_creation_check(text),
  public.uat_admin_update_user(uuid,jsonb), public.uat_admin_bulk_planner_access(uuid[],text,text[]),
  public.uat_account_creation_check(text), public.uat_access_provisioning_status(), public.uat_access_provisioning_identity(text),
  public.uat_access_provisioning_command(text,text,text,text,text)
from public, anon, authenticated, service_role;
grant execute on function public.uat_access_provisioning_status(), public.uat_access_provisioning_identity(text),
  public.uat_access_provisioning_command(text,text,text,text,text) to anon;
grant execute on function public.uat_admin_update_user(uuid,jsonb), public.uat_admin_bulk_planner_access(uuid[],text,text[]),
  public.uat_account_creation_check(text) to authenticated;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (41,'025c804c086580ab852add28fe06fa6b97b5cfbf3bfd5490d1f5e2d5b2ec19a2','supabase/migrations/20261130100040_production_line_040.sql','a99d650073ca62a18fb62049764e1fe13bb5fd96ac49625ec3f13bd0321707f2');
commit;
