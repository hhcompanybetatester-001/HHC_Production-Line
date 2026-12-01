begin;
create table uat_private.account_setup_rate (
  bucket text not null,
  kind text not null check (kind in ('probe','complete')),
  window_started timestamptz not null,
  attempts integer not null check (attempts between 1 and 12),
  primary key (bucket, kind)
);

alter table uat_private.account_setup_rate enable row level security;
revoke all on uat_private.account_setup_rate from public, anon, authenticated, service_role;

create function public.uat_account_setup_admit(login_identifier text, attempt_kind text) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  normalized text := lower(btrim(login_identifier));
  member_id uuid;
  digest bytea;
  bucket_key text;
  issued_at timestamptz := clock_timestamp();
  window_size constant interval := interval '5 minutes';
  maximum_attempts integer := case when attempt_kind = 'probe' then 12 else 5 end;
begin
  if coalesce(char_length(normalized),0) not between 1 and 254
    or attempt_kind is null or attempt_kind not in ('probe','complete') then
    raise exception 'invalid_account' using errcode = '22023';
  end if;

  select m.user_id into member_id
  from public.uat_members m join auth.users a on a.id = m.user_id
  where m.active and m.deleted_at is null and a.deleted_at is null
    and (m.username = normalized or lower(a.email) = normalized);

  if member_id is not null then
    -- Username and email share one budget, independent of the caller or proxy.
    bucket_key := 'member:' || member_id::text;
  else
    -- Unknown identifiers share 2,048 buckets, so random values cannot create unlimited rows.
    digest := sha256(convert_to(normalized, 'UTF8'));
    bucket_key := 'unknown:' || (get_byte(digest, 0) * 8 + get_byte(digest, 1) / 32)::text;
  end if;

  insert into uat_private.account_setup_rate as counter (bucket,kind,window_started,attempts)
    values (bucket_key, attempt_kind, issued_at, 1)
  on conflict (bucket,kind) do update
    set attempts = case when counter.window_started + window_size <= issued_at then 1 else counter.attempts + 1 end,
        window_started = case when counter.window_started + window_size <= issued_at then issued_at else counter.window_started end
    where counter.window_started + window_size <= issued_at or counter.attempts < maximum_attempts;

  if found then return 0; end if;
  return (
    select greatest(1,ceil(extract(epoch from (counter.window_started + window_size - clock_timestamp())))::integer)
    from uat_private.account_setup_rate counter
    where counter.bucket = bucket_key and counter.kind = attempt_kind
  );
end
$$;

revoke all on function public.uat_account_setup_admit(text,text) from public, anon, authenticated, service_role;
grant execute on function public.uat_account_setup_admit(text,text) to service_role;

create or replace function public.uat_account_setup_finish(login_identifier text, supplied_code text, chosen_password text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member_id uuid;
begin
  -- Do not take the account-management lock for invalid codes or passwords.
  member_id := uat_private.account_activation_id(login_identifier, supplied_code);
  if member_id is null then
    raise exception 'account_invalid_activation' using errcode = '42501';
  end if;
  if chosen_password is null or char_length(chosen_password) < 8 or octet_length(chosen_password) > 72
      or chosen_password collate "C" !~ '[A-Z]'
      or chosen_password collate "C" !~ '[a-z]'
      or chosen_password collate "C" !~ '[0-9]'
      or chosen_password collate "C" !~ '[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]' then
    raise exception 'account_password_policy' using errcode = '22023';
  end if;
  -- Serialize consumption with another submission, reset, or status change.
  perform pg_advisory_xact_lock(hashtextextended('uat_account_control', 0));
  member_id := uat_private.account_activation_id(login_identifier, supplied_code);
  if member_id is null then
    raise exception 'account_invalid_activation' using errcode = '42501';
  end if;
  perform uat_private.write_account_password(member_id, chosen_password);
  update uat_private.account_credential set activation_digest = null, activation_expires_at = null
  where user_id = member_id;
  return jsonb_build_object('ok', true);
end
$$;



-- Production release: legacy Product-owned Auth mutation stays closed during ordered deployment.
revoke all on function public.uat_account_setup_admit(text,text), public.uat_account_setup_finish(text,text,text) from public, anon, authenticated, service_role;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (20,'03100b84b496c58004740a4de492b40def96ac1ee45612ad20fcc273c788198c','supabase/migrations/20261130100019_production_line_019.sql','d3eb3f4f39e70679296598a55f82d80867174c23601f06bdec90a6a92f1d73ae');
commit;
