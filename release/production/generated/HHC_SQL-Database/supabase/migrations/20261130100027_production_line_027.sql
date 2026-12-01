begin;
alter table uat_private.account_setup_worker add column employee_pin_enabled boolean not null default false;
alter table uat_private.account_credential add column uses_pin boolean not null default false;

create table uat_private.employee_pin_session (
  session_id uuid primary key references auth.sessions(id) on delete cascade,
  transition_expires_at timestamptz
);

create table uat_private.employee_login_rate (
  bucket text primary key,
  opened_at timestamptz not null,
  attempts integer not null check (attempts between 1 and 6)
);

alter table uat_private.employee_pin_session enable row level security;
alter table uat_private.employee_login_rate enable row level security;
revoke all on uat_private.employee_pin_session, uat_private.employee_login_rate
  from public, anon, authenticated, service_role;

create function uat_private.employee_pin_active() returns boolean
language sql stable set search_path = '' as $$
  select exists(select 1 from uat_private.account_setup_worker where employee_pin_enabled)
$$;

create function uat_private.clear_employee_pin_on_activation() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.activation_digest is not null then new.uses_pin := false; end if;
  return new;
end;
$$;

create trigger clear_employee_pin_on_activation before insert or update of activation_digest
  on uat_private.account_credential for each row execute function uat_private.clear_employee_pin_on_activation();

create or replace function uat_private.current_account_session(member_id uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from auth.sessions live
    join public.uat_members member on member.user_id = live.user_id
    left join uat_private.account_credential credential on credential.user_id = live.user_id
    where live.user_id = member_id and live.id::text = (select auth.jwt()->>'session_id')
      and credential.activation_digest is null
      and case
        when not uat_private.employee_pin_active() then true
        when member.system_role <> 'user' then not coalesce(credential.uses_pin, false)
        else coalesce(credential.uses_pin, false) and exists (
          select 1 from uat_private.employee_pin_session accepted
          where accepted.session_id = live.id and accepted.transition_expires_at is null
        )
      end
  )
$$;

-- Keep the existing privileged password setup path while requiring the Worker
-- to derive the credential for employee activations.
alter function public.uat_account_setup_finish(text, text, text) set schema uat_private;
revoke all on function uat_private.uat_account_setup_finish(text, text, text)
  from public, anon, authenticated, service_role;

create function public.uat_account_setup_finish(login_identifier text, supplied_code text, chosen_password text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if uat_private.employee_pin_active() then
    perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
    if exists (select 1 from public.uat_members m
      where m.user_id = uat_private.account_activation_id(login_identifier, supplied_code) and m.system_role = 'user')
    then raise exception 'account_pin_policy' using errcode = '22023'; end if;
  end if;
  return uat_private.uat_account_setup_finish(login_identifier, supplied_code, chosen_password);
end;
$$;

create function public.uat_employee_pin_worker(operation text, input jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  worker_key text := nullif(current_setting('request.headers', true), '')::jsonb->>'x-hamhang-setup-key';
  worker_digest text;
  pin_enabled boolean;
  normalized text := lower(btrim(input->>'identifier'));
  member_id uuid;
  account_email text;
  account_username text;
  role_name text;
  stored_mode text;
  required_mode text;
  session_id uuid;
  waiting_activation boolean;
  key_bucket text;
  now_at timestamptz := clock_timestamp();
  window_size constant interval := interval '15 minutes';
  wait_seconds integer;
  credential text := input->>'credential';
begin
  if worker_key is null or worker_key collate "C" !~ '^[a-f0-9]{64}$' then
    raise exception 'pin_worker_forbidden' using errcode = '42501';
  end if;
  worker_digest := encode(sha256(convert_to(worker_key, 'UTF8')), 'hex');
  select employee_pin_enabled into pin_enabled
  from uat_private.account_setup_worker where key_digest = worker_digest;
  if not found then raise exception 'pin_worker_forbidden' using errcode = '42501'; end if;
  if not pin_enabled then return jsonb_build_object('enabled', false); end if;

  if operation = 'begin' then
    if coalesce(length(normalized), 0) not between 1 and 254 then
      raise exception 'invalid_credentials' using errcode = '22023';
    end if;
    select m.user_id, m.username, a.email, case when c.uses_pin then 'pin' else 'password' end,
      c.activation_digest is not null
    into member_id, account_username, account_email, stored_mode, waiting_activation
    from public.uat_members m join auth.users a on a.id = m.user_id
    left join uat_private.account_credential c on c.user_id = m.user_id
    where m.active and m.deleted_at is null and a.deleted_at is null
      and (m.username = normalized or (strpos(normalized, '@') > 0 and lower(a.email) = normalized));

    -- Aliases for a known account share its quota. Bound storage for unknown names.
    key_bucket := coalesce(member_id::text, 'unknown:' || substr(encode(sha256(convert_to(normalized, 'UTF8')), 'hex'), 1, 3));
    insert into uat_private.employee_login_rate as rate (bucket, opened_at, attempts)
    values (key_bucket, now_at, 1)
    on conflict (bucket) do update set
      attempts = case when rate.opened_at + window_size <= now_at then 1 else rate.attempts + 1 end,
      opened_at = case when rate.opened_at + window_size <= now_at then now_at else rate.opened_at end
    where rate.opened_at + window_size <= now_at or rate.attempts < 6;
    if not found then
      select greatest(1, ceil(extract(epoch from opened_at + window_size - clock_timestamp()))::integer)
        into wait_seconds from uat_private.employee_login_rate where bucket = key_bucket;
      return jsonb_build_object('retry_after', wait_seconds);
    end if;
    if waiting_activation then return '{}'::jsonb; end if;
    return jsonb_build_object('user_id', member_id, 'username', account_username, 'email', account_email, 'mode', stored_mode);
  end if;

  if operation in ('activation_mode', 'activation_finish') then
    if operation = 'activation_mode' then
      wait_seconds := public.uat_account_setup_admit_worker(normalized,
        coalesce(input->>'attempt_kind', 'probe'), input->>'source_hash', worker_digest, input->>'activation_code');
      if wait_seconds > 0 then return jsonb_build_object('retry_after', wait_seconds); end if;
    else
      perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
    end if;
    member_id := uat_private.account_activation_id(normalized, input->>'activation_code');
    select m.system_role, m.username into role_name, account_username from public.uat_members m
    where m.user_id = member_id and m.deleted_at is null;
    if not found then raise exception 'account_invalid_activation' using errcode = '42501'; end if;
    required_mode := case when role_name = 'user' then 'pin' else 'password' end;
    if operation = 'activation_mode' then
      return jsonb_build_object('required', required_mode, 'user_id', member_id, 'username', account_username);
    end if;
    if input->>'mode' is distinct from required_mode then
      raise exception 'account_credential_changed' using errcode = 'PT409';
    end if;
  elsif operation in ('verified', 'transition_finish') then
    perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
    select m.user_id, m.system_role, m.username, live.id, case when c.uses_pin then 'pin' else 'password' end
    into member_id, role_name, account_username, session_id, stored_mode
    from public.uat_members m join auth.users a on a.id = m.user_id
    join auth.sessions live on live.user_id = m.user_id
    left join uat_private.account_credential c on c.user_id = m.user_id
    where m.user_id = (select auth.uid()) and live.id::text = (select auth.jwt()->>'session_id')
      and m.active and m.deleted_at is null and a.deleted_at is null and c.activation_digest is null;
    if not found then raise exception 'sign_in_required' using errcode = 'PT401'; end if;
    required_mode := case when role_name = 'user' then 'pin' else 'password' end;
    if operation = 'verified' then
      if input->>'mode' is distinct from stored_mode or input->>'user_id' is distinct from member_id::text then
        raise exception 'sign_in_required' using errcode = 'PT401';
      end if;
      delete from uat_private.employee_login_rate where bucket = member_id::text;
      if required_mode is distinct from stored_mode then
        insert into uat_private.employee_pin_session values (session_id, now_at + interval '5 minutes')
          on conflict on constraint employee_pin_session_pkey do nothing;
        return jsonb_build_object('required', required_mode, 'username', account_username, 'user_id', member_id);
      end if;
      if required_mode = 'pin' then
        insert into uat_private.employee_pin_session values (session_id, null)
          on conflict on constraint employee_pin_session_pkey do nothing;
      end if;
      return jsonb_build_object('required', null);
    end if;
    if required_mode = stored_mode or not exists (
      select 1 from uat_private.employee_pin_session s where s.session_id = (auth.jwt()->>'session_id')::uuid
        and s.transition_expires_at > now_at
    ) then raise exception 'sign_in_required' using errcode = 'PT401'; end if;
    if input ? 'mode' and input->>'mode' is distinct from required_mode then
      raise exception 'account_credential_changed' using errcode = 'PT409';
    end if;
  elsif operation = 'transition_mode' then
    select m.user_id, m.username, m.system_role into member_id, account_username, role_name
    from public.uat_members m join auth.users a on a.id = m.user_id
    join auth.sessions live on live.user_id = m.user_id
    join uat_private.employee_pin_session s on s.session_id = live.id
    where m.user_id = (select auth.uid()) and live.id::text = (select auth.jwt()->>'session_id')
      and m.active and m.deleted_at is null and a.deleted_at is null and s.transition_expires_at > now_at;
    if not found then raise exception 'sign_in_required' using errcode = 'PT401'; end if;
    return jsonb_build_object('required', case when role_name = 'user' then 'pin' else 'password' end,
      'username', account_username, 'user_id', member_id);
  else
    raise exception 'invalid_pin_operation' using errcode = '22023';
  end if;

  if required_mode = 'pin' then
    if credential is null or credential collate "C" !~ '^[a-f0-9]{64}Aa1!$' then
      raise exception 'account_pin_policy' using errcode = '22023';
    end if;
  elsif credential is null or char_length(credential) < 8 or octet_length(credential) > 72
      or credential collate "C" !~ '[A-Z]' or credential collate "C" !~ '[a-z]'
      or credential collate "C" !~ '[0-9]' or credential collate "C" !~ '[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]' then
    raise exception 'account_password_policy' using errcode = '22023';
  end if;

  insert into uat_private.account_credential(user_id) values (member_id) on conflict (user_id) do nothing;
  perform uat_private.write_account_password(member_id, credential);
  update uat_private.account_credential set activation_digest = null, activation_expires_at = null,
    uses_pin = required_mode = 'pin' where user_id = member_id;
  delete from uat_private.employee_login_rate where bucket = member_id::text;
  return jsonb_build_object('ok', true, 'username', account_username);
end;
$$;

revoke all on function uat_private.employee_pin_active(), uat_private.clear_employee_pin_on_activation(),
  public.uat_account_setup_finish(text, text, text), public.uat_employee_pin_worker(text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.uat_account_setup_finish(text, text, text) to service_role;
grant execute on function public.uat_employee_pin_worker(text, jsonb) to anon, authenticated;



-- Production release: legacy Product-owned Auth mutation stays closed during ordered deployment.
revoke all on function public.uat_account_setup_finish(text,text,text), public.uat_employee_pin_worker(text,jsonb) from public, anon, authenticated, service_role;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (28,'a570270ad9b0ba33ed977bf7a84cf099fe8ac1660742c843e0b2f6081c5db03f','supabase/migrations/20261130100027_production_line_027.sql','65ee277e27f4012349a99d917116e0d220a09ef8b7072001c86ab4f5f60470e2');
commit;
