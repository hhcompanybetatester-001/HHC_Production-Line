begin;
create or replace function uat_private.current_account_session(member_id uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from auth.sessions active_session
    where active_session.user_id = member_id
      and active_session.id::text = (select auth.jwt()->>'session_id')
  ) and not exists (
    select 1 from uat_private.account_credential credential
    where credential.user_id = member_id and credential.activation_digest is not null
  )
$$;

create function public.uat_revoke_current_session() returns void
language sql security definer set search_path = '' as $$
  -- Revoking the Auth session also removes any refresh tokens attached to it.
  delete from auth.sessions active_session
  where active_session.user_id = (select auth.uid())
    and active_session.id::text = (select auth.jwt()->>'session_id')
$$;

revoke all on function public.uat_revoke_current_session() from public, anon, authenticated;
grant execute on function public.uat_revoke_current_session() to authenticated;



-- Production release: legacy Product-owned Auth mutation stays closed during ordered deployment.
revoke all on function public.uat_revoke_current_session() from public, anon, authenticated, service_role;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (19,'beb974b58c40d0d2ab483e675275cdf0a72114d75e13542670bfb2fbabc31ce5','supabase/migrations/20261130100018_production_line_018.sql','12cba44df6950c2ee8c5154e4ab6ded27e321ef9410cdc970867727b2afb27c7');
commit;
