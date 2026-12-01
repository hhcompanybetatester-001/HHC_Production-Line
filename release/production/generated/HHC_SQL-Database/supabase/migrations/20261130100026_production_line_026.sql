begin;
create table uat_private.google_calendar_worker (
  singleton boolean primary key default true check (singleton),
  key_digest bytea not null check (octet_length(key_digest) = 32)
);

create table uat_private.google_calendar_connection (
  user_id uuid primary key references public.uat_members(user_id) on delete cascade,
  calendar_id text not null,
  encrypted_token text not null,
  events jsonb not null default '{}',
  revision bigint not null default 1,
  synced_revision bigint not null default 0,
  next_at timestamptz not null default now(),
  lease uuid,
  lease_until timestamptz,
  attempts integer not null default 0,
  last_sync timestamptz,
  last_error text,
  force_resend boolean not null default false,
  calendar_removed boolean not null default false,
  disconnecting boolean not null default false
);

create index google_calendar_pending on uat_private.google_calendar_connection (next_at)
  where (revision <> synced_revision or disconnecting)
    and (last_error is null or last_error not in ('reconnect_required', 'cleanup_required'));

create table uat_private.google_calendar_oauth (
  user_id uuid primary key references public.uat_members(user_id) on delete cascade,
  session_id uuid not null,
  challenge text not null,
  verifier text not null,
  expires_at timestamptz not null,
  taken boolean not null default false
);

alter table uat_private.google_calendar_worker enable row level security;
alter table uat_private.google_calendar_connection enable row level security;
alter table uat_private.google_calendar_oauth enable row level security;
revoke all on uat_private.google_calendar_worker, uat_private.google_calendar_connection,
  uat_private.google_calendar_oauth from public, anon, authenticated, service_role;

create function uat_private.queue_google_calendar() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_table_name = 'uat_planner' then
    update uat_private.google_calendar_connection set revision = revision + 1 where not disconnecting;
  else
    update uat_private.google_calendar_connection set revision = revision + 1
    where user_id = new.user_id and not disconnecting;
  end if;
  return new;
end;
$$;

create trigger queue_google_calendar_planner after update of state on public.uat_planner
  for each row when ((old.state->'w', old.state->'t', old.state->'o', old.state->'ch')
    is distinct from (new.state->'w', new.state->'t', new.state->'o', new.state->'ch'))
  execute function uat_private.queue_google_calendar();

create trigger queue_google_calendar_member after update of active, deleted_at, planner_person_id on public.uat_members
  for each row when ((old.active, old.deleted_at, old.planner_person_id)
    is distinct from (new.active, new.deleted_at, new.planner_person_id))
  execute function uat_private.queue_google_calendar();

create function uat_private.google_calendar_tasks(person text) returns jsonb
language sql stable set search_path = '' as $$
  with origins as (
    select 'clip:' || (item->>'tid') || ':' || (item->>'k') || ':' ||
        coalesce(nullif(item->>'n', ''), '1') as slot,
      'clip:' || (item->>'tid') || ':' || (item->>'calendar_origin') as origin
    from public.uat_planner p
    cross join lateral jsonb_array_elements(uat_private.planner_array(p.state->'o')) rows(item)
    where item->>'calendar_origin' collate "C" ~
        '^([0-9]{4}-[0-9]{2}-[0-9]{2}:[1-9][0-9]{0,3}(:replacement)?|[a-f0-9-]{36})$'
      and coalesce(item->>'skip', '0') not in ('1', 'true')
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', coalesce(o.origin, case when exists (select 1 from origins other where other.origin = t.id)
      then t.id || ':replacement' else t.id end),
    'title', t.title, 'due_date', to_char(t.due_at at time zone 'Asia/Bangkok', 'YYYY-MM-DD')
  ) order by t.id), '[]')
  from uat_private.planner_tasks(person) t
  left join origins o on o.slot = t.id
  where t.source in ('clip', 'work') and t.due_at is not null
$$;

-- The Worker uses a dedicated capability. Public clients only have the publishable
-- API key. The database holds its SHA-256 digest and never sees the encryption key.
create function public.uat_google_calendar_worker(operation text, input jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  worker_key text := current_setting('request.headers', true)::jsonb->>'x-hamhang-calendar-key';
  owner_id uuid;
  link uat_private.google_calendar_connection;
  attempt uat_private.google_calendar_oauth;
  person text;
  now_at timestamptz := clock_timestamp();
  failure text;
begin
  if worker_key is null or worker_key collate "C" !~ '^[a-f0-9]{64}$' or not exists (
    select 1 from uat_private.google_calendar_worker
    where key_digest = sha256(convert_to(worker_key, 'UTF8'))
  ) then
    raise exception 'calendar_worker_forbidden' using errcode = '42501';
  end if;
  owner_id := (input->>'user_id')::uuid;

  if operation in ('status', 'oauth_begin', 'oauth_take', 'oauth_save', 'disconnect', 'retry') then
    if not exists (
      select 1 from public.uat_members m join auth.users a on a.id = m.user_id
      where m.user_id = owner_id and m.active and m.deleted_at is null and a.deleted_at is null
    ) then
      raise exception 'no_membership' using errcode = '42501';
    end if;
    -- Serialize user actions with each other without holding a lock over network I/O.
    perform pg_advisory_xact_lock(hashtextextended('google-calendar:' || owner_id, 0));
    select * into link from uat_private.google_calendar_connection where user_id = owner_id;
    select * into attempt from uat_private.google_calendar_oauth where user_id = owner_id;

    if operation = 'status' then
      return jsonb_build_object(
        'state', case
          when link.last_error = 'cleanup_required' then 'cleanup_required'
          when link.disconnecting then 'disconnecting'
          when link.last_error = 'reconnect_required' then 'reconnect_required'
          when link.user_id is null then 'disconnected'
          when link.last_error is not null then 'retrying'
          when link.revision <> link.synced_revision then 'pending'
          else 'synced' end,
        'last_sync', link.last_sync
      );
    end if;

    if operation = 'oauth_begin' then
      if (link.user_id is not null and (link.disconnecting or link.last_error is distinct from 'reconnect_required'))
        or (attempt.taken and attempt.expires_at > now_at) then
        raise exception 'calendar_connection_busy' using errcode = 'PT409';
      end if;
      delete from uat_private.google_calendar_oauth where expires_at <= now_at;
      insert into uat_private.google_calendar_oauth(user_id, session_id, challenge, verifier, expires_at)
      values (owner_id, (input->>'session_id')::uuid, input->>'challenge', input->>'verifier', now_at + interval '10 minutes')
      on conflict (user_id) do update set session_id = excluded.session_id, challenge = excluded.challenge,
        verifier = excluded.verifier, expires_at = excluded.expires_at, taken = false;
      return '{}'::jsonb;
    end if;

    if operation = 'oauth_take' then
      update uat_private.google_calendar_oauth set taken = true, expires_at = now_at + interval '1 minute'
      where user_id = owner_id and session_id = (input->>'session_id')::uuid
        and challenge = input->>'challenge' and not taken and expires_at > now_at
      returning * into attempt;
      if not found then return null; end if;
      return jsonb_build_object('verifier', attempt.verifier, 'calendar_id', link.calendar_id);
    end if;

    if operation = 'oauth_save' then
      delete from uat_private.google_calendar_oauth where user_id = owner_id
        and session_id = (input->>'session_id')::uuid and challenge = input->>'challenge'
        and taken and expires_at > now_at;
      if not found then
        return to_jsonb(link.calendar_id is not distinct from input->>'calendar_id'
          and link.encrypted_token is not distinct from input->>'encrypted_token');
      end if;
      insert into uat_private.google_calendar_connection as c (user_id, calendar_id, encrypted_token)
      values (owner_id, input->>'calendar_id', input->>'encrypted_token')
      on conflict (user_id) do update set encrypted_token = excluded.encrypted_token,
        events = case when c.calendar_id = excluded.calendar_id then c.events else '{}'::jsonb end,
        calendar_id = excluded.calendar_id, revision = c.revision + 1, last_error = null, attempts = 0, next_at = now_at;
      return to_jsonb(true);
    end if;

    if operation = 'disconnect' then
      if attempt.taken and attempt.expires_at > now_at then
        raise exception 'calendar_connection_busy' using errcode = 'PT409';
      end if;
      delete from uat_private.google_calendar_oauth where user_id = owner_id;
      if link.last_error = 'cleanup_required' and input->>'forget' = 'true' then
        delete from uat_private.google_calendar_connection where user_id = owner_id;
      else
        update uat_private.google_calendar_connection set disconnecting = true, attempts = 0,
          last_error = null, next_at = now_at where user_id = owner_id and not disconnecting;
      end if;
      return '{}'::jsonb;
    end if;

    update uat_private.google_calendar_connection set revision = revision + 1, next_at = now_at, force_resend = true
    where user_id = owner_id and not disconnecting and last_error is distinct from 'reconnect_required';
    return '{}'::jsonb;
  end if;

  if operation = 'oauth_release' then
    delete from uat_private.google_calendar_oauth where user_id = owner_id
      and session_id = (input->>'session_id')::uuid and challenge = input->>'challenge' and taken;
    return '{}'::jsonb;
  end if;

  if operation = 'claim' then
    with due as (
      select c.user_id from uat_private.google_calendar_connection c
      where (owner_id is null or c.user_id = owner_id) and c.next_at <= now_at
        and (c.lease_until is null or c.lease_until <= now_at)
        and (c.disconnecting or c.revision <> c.synced_revision)
        and (c.last_error is null or c.last_error not in ('reconnect_required', 'cleanup_required'))
      order by c.next_at, c.user_id limit 1 for update skip locked
    )
    update uat_private.google_calendar_connection c
    set lease = gen_random_uuid(), lease_until = now_at + interval '2 minutes', force_resend = false,
      events = case when c.force_resend then coalesce((
        select jsonb_object_agg(key, 'null'::jsonb) from jsonb_object_keys(c.events) keys(key)
      ), '{}'::jsonb) else c.events end
    from due where due.user_id = c.user_id returning c.* into link;
    if not found then return null; end if;
    if not link.disconnecting then
      select m.planner_person_id into person
      from public.uat_members m join auth.users a on a.id = m.user_id
      where m.user_id = link.user_id and m.active and m.deleted_at is null and a.deleted_at is null;
    end if;
    return jsonb_build_object('user_id', link.user_id, 'lease', link.lease, 'revision', link.revision,
      'calendar_id', link.calendar_id, 'encrypted_token', link.encrypted_token,
      'events', link.events, 'disconnecting', link.disconnecting, 'calendar_removed', link.calendar_removed,
      'tasks', case when person is not null then uat_private.google_calendar_tasks(person) else '[]'::jsonb end);
  end if;

  select * into link from uat_private.google_calendar_connection where user_id = owner_id
    and lease = (input->>'lease')::uuid and lease_until > now_at for update;
  if not found then return to_jsonb(false); end if;

  if operation = 'reserve' then
    if link.disconnecting is distinct from (input->>'disconnecting')::boolean then return to_jsonb(false); end if;
    update uat_private.google_calendar_connection set events = coalesce(input->'events', events),
      calendar_removed = calendar_removed or (disconnecting and coalesce((input->>'calendar_removed')::boolean, false)),
      encrypted_token = coalesce(input->>'encrypted_token', encrypted_token) where user_id = owner_id;
    return to_jsonb(true);
  end if;

  if operation = 'finish' then
    failure := input->>'error';
    if link.disconnecting and failure is null and input->>'disconnected' = 'true' then
      delete from uat_private.google_calendar_connection where user_id = owner_id;
      return to_jsonb(true);
    end if;
    if link.disconnecting and failure = 'reconnect_required' then failure := 'cleanup_required'; end if;
    update uat_private.google_calendar_connection set lease = null, lease_until = null,
      events = coalesce(input->'events', events),
      synced_revision = case when failure is null and input->>'complete' = 'true' then
        (input->>'revision')::bigint else synced_revision end,
      last_sync = case when failure is null and input->>'complete' = 'true' then now_at else last_sync end,
      last_error = failure, attempts = case when failure is null then 0 else least(attempts + 1, 10) end,
      next_at = case when failure is null then now_at
        else now_at + make_interval(secs => least(3600, 30 * (1 << least(attempts, 7)))) end
    where user_id = owner_id;
    return to_jsonb(true);
  end if;
  raise exception 'invalid_calendar_worker_operation' using errcode = '22023';
end;
$$;

revoke all on function uat_private.queue_google_calendar(), uat_private.google_calendar_tasks(text),
  public.uat_google_calendar_worker(text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.uat_google_calendar_worker(text, jsonb) to anon;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (27,'412eff0ee03f0f3ea58cf4e1285deb1521e64b522131070f73f9645b212fe325','supabase/migrations/20261130100026_production_line_026.sql','78a986004c1d1a51dd3a53019fc3a535534393f778bd2ab23fea83e96326d1ef');
commit;
