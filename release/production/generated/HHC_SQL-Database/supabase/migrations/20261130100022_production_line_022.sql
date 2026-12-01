begin;
create function public.uat_account_setup_admit_worker(
  login_identifier text, attempt_kind text, source_hash text, worker_digest text, supplied_code text
) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  normalized text := lower(btrim(login_identifier));
  member_id uuid;
  verified_member uuid;
  digest bytea;
  bucket_key text;
  issued_at timestamptz := clock_timestamp();
  window_size constant interval := interval '5 minutes';
  account_max constant integer := case when attempt_kind = 'probe' then 12 else 5 end;
  source_max constant integer := case when attempt_kind = 'probe' then 4 else 2 end;
begin
  -- The Worker bearer credential is compared by digest before touching a quota.
  if not exists (select 1 from uat_private.account_setup_worker where key_digest = worker_digest) then
    return -1;
  end if;
  if coalesce(char_length(normalized), 0) not between 1 and 254
    or attempt_kind is null or attempt_kind not in ('probe', 'complete')
    or source_hash is null or source_hash !~ '^[a-f0-9]{64}$'
    or supplied_code is null or supplied_code collate "C" !~ '^HHC-[A-F0-9]{24}$' then
    raise exception 'invalid_account' using errcode = '22023';
  end if;

  select m.user_id into member_id
  from public.uat_members m join auth.users a on a.id = m.user_id
  where m.active and m.deleted_at is null and a.deleted_at is null
    and (m.username = normalized or lower(a.email) = normalized);

  -- A verified code has its own quota. Finishing still revalidates and consumes it.
  if member_id is not null then
    verified_member := uat_private.account_activation_id(normalized, supplied_code);
  end if;

  if verified_member = member_id then
    bucket_key := 'verified:' || member_id::text;
  elsif member_id is not null then
    bucket_key := 'member:' || member_id::text;
  else
    digest := sha256(convert_to(normalized, 'UTF8'));
    bucket_key := 'unknown:' || (get_byte(digest, 0) * 8 + get_byte(digest, 1) / 32)::text;
  end if;

  -- One atomic update enforces both quotas. A blocked source cannot spend the
  -- account's remaining quota. Source entries are bounded by the account cap.
  insert into uat_private.account_setup_rate as counter (bucket, kind, window_started, attempts, source_counts)
    values (bucket_key, attempt_kind, issued_at, 1, jsonb_build_object(source_hash, 1))
  on conflict (bucket, kind) do update set
    attempts = case when counter.window_started + window_size <= issued_at then 1 else counter.attempts + 1 end,
    window_started = case when counter.window_started + window_size <= issued_at then issued_at else counter.window_started end,
    source_counts = case when counter.window_started + window_size <= issued_at then excluded.source_counts
      else jsonb_set(counter.source_counts, array[source_hash],
        to_jsonb(coalesce((counter.source_counts->>source_hash)::integer, 0) + 1)) end
  where counter.window_started + window_size <= issued_at
    or (counter.attempts < account_max
      and coalesce((counter.source_counts->>source_hash)::integer, 0) < source_max);

  if found then return 0; end if;
  return (
    select greatest(1, ceil(extract(epoch from (counter.window_started + window_size - clock_timestamp())))::integer)
    from uat_private.account_setup_rate counter
    where counter.bucket = bucket_key and counter.kind = attempt_kind
  );
end
$$;

revoke all on function public.uat_account_setup_admit_worker(text,text,text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.uat_account_setup_admit_worker(text,text,text,text,text) to service_role;

create or replace function uat_private.validate_planner_work_fields() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists (
    select 1
    from jsonb_array_elements(uat_private.planner_array(new.state->'w')) as work(item)
    where jsonb_typeof(item->'h') not in ('null', 'number')
      or jsonb_typeof(item->'n') is distinct from 'string'
      or (item->>'n') !~ '[^[:space:]]'
      or jsonb_typeof(item->'g') not in ('null', 'string')
      or (nullif(item->>'s', '') is not null and uat_private.planner_iso_date(item->>'s') is null)
      or (nullif(item->>'e', '') is not null and uat_private.planner_iso_date(item->>'e') is null)
  ) or exists (
    select 1
    from jsonb_array_elements(uat_private.planner_array(new.state->'t')) as clip(item)
    where jsonb_typeof(item->'eh') not in ('null', 'number')
      or jsonb_typeof(item->'md') not in ('null', 'array')
      or jsonb_path_exists(item->'md', 'strict $[*] ? (@.type() != "number" || @ < 1 || @ > 31)', '{}', true)
      or (nullif(item->>'from', '') is not null and uat_private.planner_iso_date(item->>'from') is null)
      or (nullif(item->>'to', '') is not null and uat_private.planner_iso_date(item->>'to') is null)
  ) or exists (
    select 1
    from jsonb_array_elements(uat_private.planner_array(new.state->'o')) as daily(item)
    where jsonb_typeof(item->'v') not in ('null', 'number')
      or jsonb_typeof(item->'sc') not in ('null', 'number')
      or jsonb_typeof(item->'oeh') not in ('null', 'number')
      or jsonb_typeof(item->'vp') not in ('null', 'object')
      or jsonb_path_exists(item->'vp', 'strict $.* ? (@.type() != "number" && @.type() != "null")', '{}', true)
      or (nullif(item->>'et', '') is not null and uat_private.planner_iso_date(item->>'et') is null)
      or (nullif(item->>'ete', '') is not null and uat_private.planner_iso_date(item->>'ete') is null)
  ) then
    raise exception 'invalid_planner' using errcode = '22023';
  end if;
  return new;
end
$$;



-- Production release: legacy Product-owned Auth mutation stays closed during ordered deployment.
revoke all on function public.uat_account_setup_admit_worker(text,text,text,text,text) from public, anon, authenticated, service_role;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (23,'b6949a5e3577c3f287122690c79e241c6be75b6b155f68761a9ce841055b7969','supabase/migrations/20261130100022_production_line_022.sql','2ec9deed838a0c335ff1fef4715d375f33a70b20d156483c10281373df7d9d71');
commit;
