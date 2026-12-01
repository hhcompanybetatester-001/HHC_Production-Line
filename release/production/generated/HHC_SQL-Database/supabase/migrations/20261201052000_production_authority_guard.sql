begin;

do $$
declare
  current_actor regprocedure := to_regprocedure('public.hhc_admin_current_actor()');
  claim_owner regprocedure := to_regprocedure('public.hhc_admin_claim_owner()');
  bucket record;
begin
  if current_actor is null or claim_owner is null or not exists (
    select 1
    from pg_proc procedure
    where procedure.oid in (current_actor::oid, claim_owner::oid)
      and procedure.pronargs = 0
      and procedure.prorettype = 'jsonb'::regtype
    having count(*) = 2
  ) then
    raise exception 'Production Line release requires the central HHC Admin owner foundation'
      using errcode = '55000';
  end if;

  if exists (select 1 from public.uat_members) then
    raise exception 'Production Line first production release requires an empty member roster'
      using errcode = '55000';
  end if;

  if exists (
    select 1
    from public.uat_planner planner
    where planner.id
      and (
        jsonb_array_length(planner.state->'t') <> 0
        or jsonb_array_length(planner.state->'o') <> 0
        or jsonb_array_length(planner.state->'w') <> 0
        or jsonb_array_length(planner.state->'pp') <> 0
      )
  ) then
    raise exception 'Production Line first production release contains planner tenant data'
      using errcode = '55000';
  end if;

  if not exists (
    select 1 from uat_private.access_provisioning_config
    where id and token_digest is null
  ) or exists (select 1 from uat_private.access_provisioning_identity)
    or exists (select 1 from uat_private.access_provisioning_receipt)
    or exists (select 1 from uat_private.access_provisioning_audit) then
    raise exception 'Production Line provisioning must start unconfigured and empty'
      using errcode = '55000';
  end if;

  update uat_private.access_provisioning_config
  set managed = true, token_digest = null
  where id;

  if exists (select 1 from public.uat_cash_requests)
    or exists (select 1 from public.uat_cash_events)
    or exists (select 1 from storage.objects where bucket_id = 'uat-receipts') then
    raise exception 'Production Line release cannot discard Pretty Cash data'
      using errcode = '55000';
  end if;

  select candidate.public, candidate.file_size_limit, candidate.allowed_mime_types
    into bucket
    from storage.buckets candidate
    where candidate.id = 'uat-receipts';
  if found and bucket.public is distinct from false then
    raise exception 'Production Line legacy receipt bucket must remain private'
      using errcode = '55000';
  end if;
  if exists (
    select 1 from pg_policies
    where schemaname='storage' and tablename='objects'
      and policyname in ('uat_receipt_upload','uat_receipt_download')
  ) then
    raise exception 'Production Line legacy receipt policies must already be disabled'
      using errcode = '55000';
  end if;
end
$$;

drop function if exists public.uat_cash_attach(uuid, text);
drop function if exists public.uat_cash_transition(uuid, text, text);
drop function if exists public.uat_cash_detail(uuid);
drop function if exists public.uat_cash_save(uuid, text, integer);
drop function if exists public.uat_cash_list();
drop function if exists public.uat_receipt_allowed(text, boolean);
drop function if exists uat_private.cash_event(public.uat_cash_requests, public.uat_members, text, text);
drop function if exists uat_private.can_read_cash(public.uat_cash_requests, public.uat_members);

-- Supabase owns storage.buckets and may reject DELETE even when no row matches.
-- The unused legacy bucket stays private and empty; no policy can read or write it.
drop table public.uat_cash_events;
drop table public.uat_cash_requests;
alter table public.uat_members drop column cash_role;

comment on schema uat_private is
  'Production Line private implementation schema. The uat_ prefix is a legacy internal API identifier, not an environment or tenant.';

comment on table uat_private.access_provisioning_config is
  'Central Admin Console is the sole employee access authority. The first release is managed and fail-closed while its production executor credential remains unconfigured.';



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (43,'a961468022b9279bc5ccfdf2b4b58100f6f58fae422f1bd8c6e76aa959b8a4bf','supabase/migrations/20261201052000_production_authority_guard.sql','cb30bee6f03b7a6136389189ac92758f77d464aa931efb7f6a22f44cc74c0af5');
commit;
