begin;

-- Production Line memberships are opt-in. Creating an identity row must not
-- grant application access or Planner tabs before an explicit Hub command.
alter table public.uat_members alter column active set default false;
alter table public.uat_members alter column planner_tabs set default '{}'::text[];

-- Supabase Auth owns passwords and shared sessions in Production. Remove the
-- legacy application-owned trigger and every callable credential/reset RPC.
drop trigger if exists uat_guard_account_password on auth.users;
drop function if exists public.uat_account_register_activation(uuid, uuid, text, text, text);
drop function if exists public.uat_account_setup_probe(text, text);
drop function if exists public.uat_account_setup_finish(text, text, text);
drop function if exists public.uat_account_reset_password(uuid);
drop function if exists public.uat_admin_password_history();
drop function if exists public.uat_account_setup_admit(text, text);
drop function if exists public.uat_account_setup_admit_worker(text, text, text, text);
drop function if exists public.uat_account_setup_admit_worker(text, text, text, text, text);
drop function if exists public.uat_employee_pin_worker(text, jsonb);
drop function if exists public.uat_revoke_current_session();

drop function if exists uat_private.uat_account_setup_finish(text, text, text);
drop function if exists uat_private.issue_account_activation(uuid);
drop function if exists uat_private.account_activation_id(text, text);
drop function if exists uat_private.write_account_password(uuid, text);
drop function if exists uat_private.guard_account_password();

comment on table uat_private.account_credential is
  'Legacy inert credential metadata retained only for schema compatibility. Production password and session authority belongs to shared Supabase Auth.';

commit;
