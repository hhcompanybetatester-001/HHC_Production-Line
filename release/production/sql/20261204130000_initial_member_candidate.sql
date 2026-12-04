-- SOURCE CANDIDATE ONLY. Do not install or expose: the central target verifier,
-- its returned facts, owner, locks and PL execution authority are not yet pinned.
-- This deliberately cannot create or change any member or identity mapping.
begin;

create table uat_private.pl_initial_member_receipt (
  request_id uuid primary key,
  subject_id uuid not null unique,
  employee_id text collate "C" not null unique check (length(employee_id) between 1 and 160),
  external_subject text collate "C" not null unique check (uat_private.access_valid_subject(external_subject)),
  source_receipt_id uuid not null unique,
  approval_version bigint not null check (approval_version > 0),
  created_at timestamptz not null default clock_timestamp()
);
alter table uat_private.pl_initial_member_receipt enable row level security;
alter table uat_private.pl_initial_member_receipt force row level security;
revoke all on uat_private.pl_initial_member_receipt from public, anon, authenticated, service_role;
create trigger immutable_pl_initial_member_receipt
  before update or delete or truncate on uat_private.pl_initial_member_receipt
  for each statement execute function uat_private.access_immutable_record();

-- This is an interface reservation, not an authorization implementation.
-- hhc_admin.pl_initial_member_context(uuid) has only a proposed name today;
-- neither its return contract nor its actor/lifecycle/registry locks are
-- established here. Never accept a caller-supplied approval flag as a substitute.
create function uat_private.pl_initial_member(p_request uuid) returns jsonb
language plpgsql volatile security invoker set search_path = '' as $$
begin
  raise exception 'authority_contract_pending' using errcode = '55000';
end
$$;
revoke all on function uat_private.pl_initial_member(uuid)
  from public, anon, authenticated, service_role;

commit;
