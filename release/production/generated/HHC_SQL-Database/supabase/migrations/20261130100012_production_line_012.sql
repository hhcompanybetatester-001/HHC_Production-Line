begin;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

create table uat_private.account_credential (
  user_id uuid primary key references public.uat_members(user_id) on delete cascade,
  activation_digest bytea check (octet_length(activation_digest) = 32),
  activation_expires_at timestamptz,
  password_write_backend integer,
  check ((activation_digest is null) = (activation_expires_at is null))
);

create table uat_private.account_password_reset_event (
  id bigint generated always as identity primary key,
  actor_id uuid not null,
  actor_username text not null,
  target_id uuid not null,
  target_username text not null,
  reset_at timestamptz not null
);

alter table uat_private.account_credential enable row level security;
alter table uat_private.account_password_reset_event enable row level security;
revoke all on uat_private.account_credential, uat_private.account_password_reset_event
  from public, anon, authenticated, service_role;
revoke all on sequence uat_private.account_password_reset_event_id_seq
  from public, anon, authenticated, service_role;

create function uat_private.current_account_session(member_id uuid) returns boolean
language sql stable set search_path = '' as $$
  select coalesce((
    select credential.activation_digest is null and exists (
      select 1 from auth.sessions auth_session
      where auth_session.user_id = member_id
        and auth_session.id::text = (select auth.jwt()->>'session_id')
    )
    from uat_private.account_credential credential where credential.user_id = member_id
  ), true)
$$;

create or replace function uat_private.member() returns public.uat_members
language plpgsql stable set search_path = '' as $$
declare
  member public.uat_members;
begin
  select * into member from public.uat_members where user_id = auth.uid() and active;
  if not found then
    raise exception 'no_membership' using errcode = '42501';
  end if;
  if not uat_private.current_account_session(member.user_id) then
    raise exception 'sign_in_required' using errcode = 'PT401';
  end if;
  return member;
end;
$$;

create or replace function public.uat_receipt_allowed(file_path text, writing boolean) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members;
begin
  select * into member from public.uat_members where user_id = auth.uid() and active;
  if not found or not uat_private.current_account_session(member.user_id) then return false; end if;
  if writing and member.cash_role = 'requester' then
    return exists (select 1 from public.uat_cash_requests item
      where item.requester_id = member.user_id and item.status in ('draft', 'returned')
        and item.requester_id::text = split_part(file_path, '/', 1)
        and item.id::text = split_part(file_path, '/', 2)
        and split_part(file_path, '/', 3) ~ '^[a-zA-Z0-9_-]{1,60}\.(pdf|jpg|png)$'
        and array_length(string_to_array(file_path, '/'), 1) = 3);
  end if;
  if writing then return false; end if;
  return exists (select 1 from public.uat_cash_requests item
    where item.receipt_path = file_path and uat_private.can_read_cash(item, member));
end;
$$;

create function uat_private.guard_account_password() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- Supabase Auth's administrative soft delete clears the credential.
  if old.deleted_at is null and new.deleted_at is not null
      and coalesce(new.encrypted_password, '') = '' then
    return new;
  end if;

  if exists (
    select 1 from public.uat_members member
    where member.user_id = old.id and member.system_role <> 'admin'
  ) and not exists (
    select 1 from uat_private.account_credential credential
    where credential.user_id = old.id and credential.password_write_backend = pg_backend_pid()
  ) then
    raise exception 'account_password_managed' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger uat_guard_account_password
before update of encrypted_password on auth.users
for each row when (old.encrypted_password is distinct from new.encrypted_password)
execute function uat_private.guard_account_password();

create function uat_private.write_account_password(member_id uuid, new_password text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- Only this function can set the marker in the same transaction as the Auth write.
  update uat_private.account_credential set password_write_backend = pg_backend_pid()
  where user_id = member_id;

  update auth.users
  set encrypted_password = extensions.crypt(new_password, extensions.gen_salt('bf', 10))
  where id = member_id and deleted_at is null;
  if not found then
    raise exception 'account_inactive' using errcode = '22023';
  end if;

  update uat_private.account_credential set password_write_backend = null
  where user_id = member_id;

  delete from auth.sessions where user_id = member_id;
end;
$$;

create function uat_private.issue_account_activation(member_id uuid) returns jsonb
language plpgsql set search_path = '' as $$
declare
  activation_code text := 'HHC-' || upper(encode(extensions.gen_random_bytes(12), 'hex'));
  expires_at timestamptz := clock_timestamp() + interval '24 hours';
begin
  insert into uat_private.account_credential(user_id, activation_digest, activation_expires_at)
  values (member_id, sha256(convert_to(activation_code, 'UTF8')), expires_at)
  on conflict (user_id) do update
  set activation_digest = excluded.activation_digest, activation_expires_at = excluded.activation_expires_at;

  -- A separate, undisclosed password invalidates the previous bcrypt hash immediately.
  perform uat_private.write_account_password(member_id, encode(extensions.gen_random_bytes(32), 'hex'));
  return jsonb_build_object('activation_code', activation_code, 'activation_expires_at', expires_at);
end;
$$;

create function public.uat_account_register_activation(
  actor_id uuid, created_user_id uuid, requested_username text, requested_name text, requested_department text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  registered jsonb;
begin
  registered := public.uat_account_register(
    actor_id, created_user_id, requested_username, requested_name, requested_department
  );
  return registered || uat_private.issue_account_activation(created_user_id);
end;
$$;

create function uat_private.account_activation_id(login_identifier text, supplied_code text) returns uuid
language sql set search_path = '' as $$
  select member.user_id
  from uat_private.account_credential credential
  join public.uat_members member using (user_id)
  join auth.users account on account.id = member.user_id
  where btrim(supplied_code) collate "C" ~ '^HHC-[A-F0-9]{24}$'
    and credential.activation_digest = sha256(convert_to(btrim(supplied_code), 'UTF8'))
    and credential.activation_expires_at > clock_timestamp()
    and member.active and account.deleted_at is null
    and (member.username = lower(btrim(login_identifier)) or lower(account.email) = lower(btrim(login_identifier)))
$$;

create function public.uat_account_setup_probe(login_identifier text, supplied_code text) returns boolean
language sql security definer set search_path = '' as $$
  select uat_private.account_activation_id(login_identifier, supplied_code) is not null
$$;

create function public.uat_account_setup_finish(login_identifier text, supplied_code text, chosen_password text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member_id uuid;
begin
  -- Serialize issuance, consumption and changes to account details or status.
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
  member_id := uat_private.account_activation_id(login_identifier, supplied_code);
  if member_id is null then
    raise exception 'account_invalid_activation' using errcode = '42501';
  end if;

  -- bcrypt accepts at most 72 UTF-8 bytes. Match the four ASCII punctuation ranges.
  if chosen_password is null or char_length(chosen_password) < 8 or octet_length(chosen_password) > 72
      or chosen_password collate "C" !~ '[A-Z]'
      or chosen_password collate "C" !~ '[a-z]'
      or chosen_password collate "C" !~ '[0-9]'
      or chosen_password collate "C" !~ '[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]' then
    raise exception 'account_password_policy' using errcode = '22023';
  end if;

  perform uat_private.write_account_password(member_id, chosen_password);
  update uat_private.account_credential set activation_digest = null, activation_expires_at = null
  where user_id = member_id;
  return jsonb_build_object('ok', true);
end;
$$;

create function public.uat_account_reset_password(target_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor public.uat_members;
  target public.uat_members;
  activation jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
  actor := uat_private.account_admin();
  select * into target from public.uat_members where user_id = target_id;
  if not found then
    raise exception 'account_not_found' using errcode = 'PT404';
  end if;
  if target.system_role = 'admin' or target.user_id = actor.user_id then
    raise exception 'account_protected' using errcode = '42501';
  end if;
  if not target.active then
    raise exception 'account_inactive' using errcode = '22023';
  end if;

  activation := uat_private.issue_account_activation(target.user_id);
  insert into uat_private.account_password_reset_event(actor_id, actor_username, target_id, target_username, reset_at)
  values (actor.user_id, actor.username, target.user_id, target.username, clock_timestamp());
  return jsonb_build_object('username', target.username) || activation;
end;
$$;

create function public.uat_admin_password_history() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform uat_private.account_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'actor_username', event.actor_username, 'target_username', event.target_username, 'reset_at', event.reset_at
    ) order by event.id desc)
    from (select * from uat_private.account_password_reset_event order by id desc limit 100) event
  ), '[]'::jsonb);
end;
$$;

revoke all on function uat_private.current_account_session(uuid), uat_private.guard_account_password(),
  uat_private.write_account_password(uuid, text), uat_private.issue_account_activation(uuid),
  uat_private.account_activation_id(text, text)
from public, anon, authenticated, service_role;

revoke all on function public.uat_account_register(uuid, uuid, text, text, text),
  public.uat_account_register_activation(uuid, uuid, text, text, text),
  public.uat_account_setup_probe(text, text), public.uat_account_setup_finish(text, text, text),
  public.uat_account_reset_password(uuid), public.uat_admin_password_history()
from public, anon, authenticated, service_role;

grant execute on function public.uat_account_register_activation(uuid, uuid, text, text, text),
  public.uat_account_setup_probe(text, text), public.uat_account_setup_finish(text, text, text)
to service_role;
grant execute on function public.uat_account_reset_password(uuid), public.uat_admin_password_history()
to authenticated;



-- Production release: legacy Product-owned Auth mutation stays closed during ordered deployment.
revoke all on function public.uat_account_register_activation(uuid,uuid,text,text,text), public.uat_account_setup_probe(text,text), public.uat_account_setup_finish(text,text,text), public.uat_account_reset_password(uuid), public.uat_admin_password_history() from public, anon, authenticated, service_role;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (13,'05b00f3d5f99840dcf05a736a6158361b95887c48762f095f71d772571415d0d','supabase/migrations/20261130100012_production_line_012.sql','b026db7ab17ece3274e1e1d7497656234408f91ae8066b4f0a96106b437275f4');
commit;
