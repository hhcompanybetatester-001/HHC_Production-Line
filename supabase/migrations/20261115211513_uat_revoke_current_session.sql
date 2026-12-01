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

