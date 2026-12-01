begin;
create schema uat_private;
revoke all on schema uat_private from public;

create table public.uat_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null,
  department text not null,
  planner_role text not null default 'none' check (planner_role in ('none', 'admin', 'team')),
  planner_person_id text,
  cash_role text not null default 'none' check (cash_role in ('none', 'requester', 'reviewer', 'accounting')),
  active boolean not null default true,
  check (planner_role <> 'team' or planner_person_id is not null)
);

create table public.uat_planner (
  id boolean primary key default true check (id),
  version integer not null default 0,
  state jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

insert into public.uat_planner(state) values (
  '{"ch":[{"id":"yt","n":"YouTube Shorts","s":"YT","c":"#cc3434","on":1,"p":"YouTube"}],"t":[],"o":[],"w":[],"pp":[],"st":[{"n":"วางแผน","c":"#6b7280"},{"n":"กำลังดำเนินการ","c":"#b45309"},{"n":"ลงแล้ว","c":"#15803d","d":1,"adm":1},{"n":"เลื่อน","c":"#b91c1c"}],"cfg":{}}'
);

create table public.uat_planner_changes (
  version integer primary key,
  actor_id uuid not null,
  created_at timestamptz not null default now()
);

create table public.uat_cash_requests (
  id uuid primary key,
  number bigint generated always as identity unique,
  requester_id uuid not null,
  requester_name text not null,
  department text not null,
  description text not null check (char_length(description) between 1 and 500),
  amount_satang integer not null check (amount_satang > 0),
  status text not null default 'draft'
    check (status in ('draft', 'submitted', 'returned', 'approved', 'paid', 'closed')),
  receipt_path text,
  payment_ref text,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.uat_cash_events (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.uat_cash_requests(id),
  actor_id uuid not null,
  actor_name text not null,
  action text not null,
  note text not null default '',
  created_at timestamptz not null default now()
);
create index on public.uat_cash_events(request_id, id);

alter table public.uat_members enable row level security;
alter table public.uat_planner enable row level security;
alter table public.uat_planner_changes enable row level security;
alter table public.uat_cash_requests enable row level security;
alter table public.uat_cash_events enable row level security;
revoke all on public.uat_members, public.uat_planner, public.uat_planner_changes,
  public.uat_cash_requests, public.uat_cash_events from anon, authenticated;
grant select, insert, update on public.uat_members, public.uat_planner to service_role;

create function uat_private.member() returns public.uat_members
language plpgsql stable set search_path = '' as $$
declare
  member public.uat_members;
begin
  select * into member from public.uat_members where user_id = auth.uid() and active;
  if not found then
    raise exception 'no_membership' using errcode = '42501';
  end if;
  return member;
end;
$$;

create function public.uat_profile() returns jsonb
language sql stable security definer set search_path = '' as $$
  select to_jsonb(uat_private.member()) - 'active'
$$;

create function public.uat_planner_read() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
begin
  if member.planner_role = 'none' then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  return (select jsonb_build_object('version', version, 'state', state)
    from public.uat_planner where id);
end;
$$;

create function uat_private.is_team_task(task jsonb, person_id text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(task->>'src' = 'team' and task->'a' = jsonb_build_array(person_id), false)
$$;

create function uat_private.check_team_plan(prior jsonb, incoming jsonb, person_id text) returns void
language plpgsql set search_path = '' as $$
declare
  edit record;
  template jsonb;
  editors jsonb;
  old_status text;
  new_status text;
  row_defaults constant jsonb := '{"skip":0,"v":null,"sc":null,"rd":"","ed":[],"edx":0,"ch":null,"et":"","ete":"","oeh":null,"vm":"","vp":null}';
begin
  if prior - 'o' - 'w' <> incoming - 'o' - 'w'
    or exists (
      select 1 from jsonb_array_elements(prior->'w') previous
      full join jsonb_array_elements(incoming->'w') proposed
        on previous->>'id' = proposed->>'id'
      where previous is distinct from proposed
        and ((previous is not null and not uat_private.is_team_task(previous, person_id))
          or (proposed is not null and not uat_private.is_team_task(proposed, person_id)))
    ) then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  for edit in
    select previous as was, proposed as next
    from jsonb_array_elements(prior->'o') previous
    full join jsonb_array_elements(incoming->'o') proposed
      on previous->>'tid' = proposed->>'tid' and previous->>'k' = proposed->>'k'
        and previous->>'n' = proposed->>'n'
    where previous is distinct from proposed
  loop
    select item into template from jsonb_array_elements(prior->'t') item
      where item->>'id' = coalesce(edit.was, edit.next)->>'tid';
    editors := case when edit.was->>'edx' = '1' then '[]'::jsonb
      when coalesce(edit.was->'ed', '[]'::jsonb) <> '[]'::jsonb then edit.was->'ed'
      else coalesce(template->'ded', '[]'::jsonb) end;
    old_status := coalesce(nullif(edit.was->>'st', ''), template->>'st');
    new_status := coalesce(nullif(edit.next->>'st', ''), template->>'st');
    if template is null or not (editors ? person_id) or edit.next is null
      or (edit.was is not null and edit.was - 'st' - 'note' <> edit.next - 'st' - 'note')
      or (edit.was is null and (
        edit.next->>'n' <> '1'
        or not (row_defaults @> (edit.next - 'st' - 'note' - 'tid' - 'k' - 'n'))
      ))
      or (old_status is distinct from new_status and exists (
        select 1 from jsonb_array_elements(prior->'st') status
        where status->>'adm' in ('1', 'true') and status->>'n' in (old_status, new_status)
      )) then
      raise exception 'planner_forbidden' using errcode = '42501';
    end if;
  end loop;
end;
$$;

create function public.uat_planner_save(expected_version integer, incoming jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
  current_plan public.uat_planner;
  item jsonb;
  collection text;
begin
  if member.planner_role = 'none' then
    raise exception 'planner_forbidden' using errcode = '42501';
  end if;
  if incoming is null or jsonb_typeof(incoming) <> 'object'
    or octet_length(incoming::text) > 1500000 or jsonb_typeof(incoming->'cfg') is distinct from 'object' then
    raise exception 'invalid_planner' using errcode = '22023';
  end if;
  foreach collection in array array['ch','t','o','w','pp','st'] loop
    if jsonb_typeof(incoming->collection) is distinct from 'array' then
      raise exception 'invalid_planner' using errcode = '22023';
    end if;
    for item in select value from jsonb_array_elements(incoming->collection) loop
      if jsonb_typeof(item) <> 'object'
        or (item ? 'c' and coalesce(item->>'c','') !~ '^#[a-fA-F0-9]{3}([a-fA-F0-9]{3})?$')
        or (collection in ('t','ch','w','pp') and coalesce(item->>'id','') !~ '^[a-zA-Z0-9_-]{1,100}$')
        or (collection = 'o' and (
          coalesce(item->>'tid','') !~ '^[a-zA-Z0-9_-]{1,100}$'
          or coalesce(item->>'k','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          or coalesce(item->>'n','') !~ '^[1-9][0-9]{0,3}$'
        )) then
        raise exception 'invalid_planner' using errcode = '22023';
      end if;
    end loop;
    if collection <> 'st' and exists (
      select 1 from jsonb_array_elements(incoming->collection) value
      group by (case when collection = 'o' then concat_ws('/', value->>'tid', value->>'k', value->>'n') else value->>'id' end)
      having count(*) > 1
    ) then
      raise exception 'invalid_planner' using errcode = '22023';
    end if;
  end loop;
  select * into current_plan from public.uat_planner where id for update;
  if current_plan.version is distinct from expected_version then
    raise exception 'planner_conflict' using errcode = '40001';
  end if;
  if member.planner_role = 'team' then
    perform uat_private.check_team_plan(current_plan.state, incoming, member.planner_person_id);
  end if;
  update public.uat_planner set state = incoming, version = version + 1,
    updated_at = now(), updated_by = member.user_id where id
    returning * into current_plan;
  insert into public.uat_planner_changes values (current_plan.version, member.user_id);
  return jsonb_build_object('version', current_plan.version);
end;
$$;

create function uat_private.can_read_cash(item public.uat_cash_requests, member public.uat_members)
returns boolean language sql stable set search_path = '' as $$
  select member.cash_role <> 'none' and (
    item.requester_id = member.user_id
    or (member.cash_role in ('reviewer', 'accounting') and item.status <> 'draft')
  );
$$;

create function uat_private.cash_event(item public.uat_cash_requests, member public.uat_members, event_action text, event_note text)
returns void language sql set search_path = '' as $$
  insert into public.uat_cash_events(request_id, actor_id, actor_name, action, note)
    values (item.id, member.user_id, member.full_name, event_action, event_note);
$$;

create function public.uat_cash_list() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
begin
  if member.cash_role = 'none' then
    raise exception 'cash_forbidden' using errcode = '42501';
  end if;
  return coalesce((select jsonb_agg(to_jsonb(request) order by request.number desc)
    from public.uat_cash_requests request
    where uat_private.can_read_cash(request, member)), '[]'::jsonb);
end;
$$;

create function public.uat_cash_detail(request_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
  item public.uat_cash_requests;
begin
  select * into item from public.uat_cash_requests where id = request_id;
  if not found or not uat_private.can_read_cash(item, member) then
    raise exception 'cash_forbidden' using errcode = '42501';
  end if;
  return jsonb_build_object('request', to_jsonb(item), 'history', coalesce((
    select jsonb_agg(to_jsonb(event) order by event.id) from public.uat_cash_events event where event.request_id = item.id
  ), '[]'::jsonb));
end;
$$;

create function public.uat_cash_save(request_id uuid, request_description text, request_amount integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
  item public.uat_cash_requests;
begin
  if member.cash_role <> 'requester' then
    raise exception 'cash_forbidden' using errcode = '42501';
  end if;
  if request_id is null or not coalesce(char_length(trim(request_description)) between 1 and 500, false)
    or coalesce(request_amount, 0) < 1 then
    raise exception 'invalid_cash_form' using errcode = '22023';
  end if;
  insert into public.uat_cash_requests(id, requester_id, requester_name, department, description, amount_satang)
    values (request_id, member.user_id, member.full_name, member.department, trim(request_description), request_amount)
    on conflict (id) do nothing returning * into item;
  if found then
    perform uat_private.cash_event(item, member, 'create', '');
    return to_jsonb(item);
  end if;
  select * into item from public.uat_cash_requests where id = request_id for update;
  if item.requester_id <> member.user_id or item.status not in ('draft', 'returned') then
    raise exception 'cash_forbidden' using errcode = '42501';
  end if;
  if item.description <> trim(request_description) or item.amount_satang <> request_amount then
    update public.uat_cash_requests set description = trim(request_description), amount_satang = request_amount,
      updated_at = now() where id = request_id returning * into item;
    perform uat_private.cash_event(item, member, 'edit', '');
  end if;
  return to_jsonb(item);
end;
$$;

insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('uat-receipts', 'uat-receipts', false, 5242880, array['application/pdf', 'image/jpeg', 'image/png']);

create function public.uat_receipt_allowed(file_path text, writing boolean) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  member public.uat_members;
begin
  select * into member from public.uat_members where user_id = auth.uid() and active;
  if not found then return false; end if;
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

create policy uat_receipt_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'uat-receipts' and public.uat_receipt_allowed(name, true));
create policy uat_receipt_download on storage.objects for select to authenticated
  using (bucket_id = 'uat-receipts' and public.uat_receipt_allowed(name, false));

create function public.uat_cash_attach(request_id uuid, file_path text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
  item public.uat_cash_requests;
begin
  select * into item from public.uat_cash_requests where id = request_id for update;
  if not found or item.requester_id <> member.user_id or split_part(file_path, '/', 2) <> request_id::text
    or not public.uat_receipt_allowed(file_path, true) then
    raise exception 'cash_forbidden' using errcode = '42501';
  end if;
  if not exists (select 1 from storage.objects where bucket_id = 'uat-receipts' and name = file_path) then
    raise exception 'receipt_missing' using errcode = '22023';
  end if;
  if item.receipt_path is distinct from file_path then
    update public.uat_cash_requests set receipt_path = file_path, updated_at = now()
      where id = request_id returning * into item;
    perform uat_private.cash_event(item, member, 'attach', '');
  end if;
  return to_jsonb(item);
end;
$$;

create function public.uat_cash_transition(request_id uuid, requested_action text, action_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  member public.uat_members := uat_private.member();
  item public.uat_cash_requests;
  next_status text;
  note text := trim(coalesce(action_note, ''));
begin
  select * into item from public.uat_cash_requests where id = request_id for update;
  if not found or not uat_private.can_read_cash(item, member) then
    raise exception 'cash_forbidden' using errcode = '42501';
  end if;
  case requested_action
    when 'submit' then
      if member.cash_role <> 'requester' or item.requester_id <> member.user_id then
        raise exception 'cash_forbidden' using errcode = '42501';
      end if;
      if item.status = 'submitted' then return to_jsonb(item); end if;
      if item.receipt_path is null then raise exception 'receipt_missing' using errcode = '22023'; end if;
      if item.status in ('draft', 'returned') then next_status := 'submitted'; end if;
    when 'approve', 'return' then
      if member.cash_role <> 'reviewer' or item.requester_id = member.user_id then
        raise exception 'cash_forbidden' using errcode = '42501';
      end if;
      if requested_action = 'return' and note = '' then raise exception 'return_reason_required' using errcode = '22023'; end if;
      if item.status = 'submitted' then next_status := case requested_action when 'approve' then 'approved' else 'returned' end; end if;
    when 'pay', 'close' then
      if member.cash_role <> 'accounting' or item.requester_id = member.user_id then
        raise exception 'cash_forbidden' using errcode = '42501';
      end if;
      if requested_action = 'pay' then
        if item.status in ('paid', 'closed') and item.payment_ref = note then return to_jsonb(item); end if;
        if note = '' or char_length(note) > 100 then raise exception 'payment_reference_required' using errcode = '22023'; end if;
        if item.status = 'approved' then next_status := 'paid'; end if;
      else
        if item.status = 'closed' then return to_jsonb(item); end if;
        if item.status = 'paid' then next_status := 'closed'; end if;
      end if;
    else
      raise exception 'invalid_cash_action' using errcode = '22023';
  end case;
  if next_status is null or char_length(note) > 500 then
    raise exception 'invalid_cash_transition' using errcode = '22023';
  end if;
  update public.uat_cash_requests set status = next_status, updated_at = now(),
    payment_ref = case when next_status = 'paid' then note else payment_ref end,
    paid_at = case when next_status = 'paid' then now() else paid_at end
    where id = request_id returning * into item;
  perform uat_private.cash_event(item, member, requested_action, note);
  return to_jsonb(item);
end;
$$;

revoke all on function public.uat_profile(), public.uat_planner_read(), public.uat_planner_save(integer, jsonb),
  public.uat_cash_list(), public.uat_cash_detail(uuid), public.uat_cash_save(uuid, text, integer),
  public.uat_cash_attach(uuid, text), public.uat_cash_transition(uuid, text, text),
  public.uat_receipt_allowed(text, boolean) from public, anon, authenticated;
grant execute on function public.uat_profile(), public.uat_planner_read(), public.uat_planner_save(integer, jsonb),
  public.uat_cash_list(), public.uat_cash_detail(uuid), public.uat_cash_save(uuid, text, integer),
  public.uat_cash_attach(uuid, text), public.uat_cash_transition(uuid, text, text),
  public.uat_receipt_allowed(text, boolean) to authenticated;



-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
create table uat_private.production_release_phase (
  phase_order smallint primary key check (phase_order between 2 and 43),
  phase_id text not null unique check (phase_id collate "C" ~ '^[0-9a-f]{64}$'),
  target text not null unique,
  content_sha256 text not null check (content_sha256 collate "C" ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz not null default clock_timestamp()
);
revoke all on uat_private.production_release_phase from public, anon, authenticated, service_role;
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (2,'f9b7f12a3fd295b73e347bc4e31ff4457093e3fd5d36dd8abe5549970052941d','supabase/migrations/20261130100001_production_line_001.sql','397cb300747fd63a9cdc1eaf7a8256f175050b2111c186b79be4db15b1413dee');
commit;
