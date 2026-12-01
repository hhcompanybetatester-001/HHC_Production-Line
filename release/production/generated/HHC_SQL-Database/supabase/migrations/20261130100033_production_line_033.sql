begin;
-- Workflow-scoped video review for Hamhang Production Line UAT.
-- Large video bytes remain on the LAN Media Agent; Postgres is the control plane.

alter table uat_private.workflow_artifact
  alter column sha256_hex drop not null,
  add column storage_kind text not null default 'supabase'
    check (storage_kind in ('supabase','lan')),
  add column media_state text
    check (media_state is null or media_state in ('reserved','commit_pending','committed','expired','deleted')),
  add column media_commit_id uuid,
  add column media_probe jsonb,
  add column media_committed_at timestamptz;

create table uat_private.review_scope (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references uat_private.workflow_project(id),
  stage_id uuid not null,
  submission_id uuid not null,
  round_id uuid not null,
  artifact_id uuid not null references uat_private.workflow_artifact(id),
  revision_number integer not null check (revision_number > 0),
  editor_id uuid not null,
  status text not null default 'pending'
    check (status in ('pending','returned','superseded','approved','closed')),
  returned_slot_id uuid,
  returned_owner_id uuid,
  version bigint not null default 0 check (version >= 0),
  event_cursor bigint not null default 0 check (event_cursor >= 0),
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  unique(project_id,stage_id,submission_id),
  unique(round_id)
);
create index review_scope_project_stage on uat_private.review_scope(project_id,stage_id,revision_number desc);
create index review_scope_artifact on uat_private.review_scope(artifact_id);

create table uat_private.review_comment (
  id uuid primary key,
  ordinal bigint generated always as identity,
  scope_id uuid not null references uat_private.review_scope(id) on delete cascade,
  parent_id uuid references uat_private.review_comment(id),
  author_id uuid not null,
  author_name text not null,
  body text,
  frame_ms bigint,
  frame_index bigint,
  annotation jsonb,
  blocking boolean not null default false,
  completed_at timestamptz,
  completed_by uuid,
  edited_at timestamptz,
  deleted_at timestamptz,
  deleted_by uuid,
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  version bigint not null default 1 check(version > 0),
  check (parent_id is null or not blocking),
  check (frame_ms is null or frame_ms >= 0),
  check (frame_index is null or frame_index >= 0),
  check ((completed_at is null)=(completed_by is null)),
  check ((deleted_at is null)=(deleted_by is null))
);
create index review_comment_roots on uat_private.review_comment(scope_id,ordinal) where parent_id is null;
create index review_comment_replies on uat_private.review_comment(scope_id,parent_id,ordinal) where parent_id is not null;
create index review_comment_blocking on uat_private.review_comment(scope_id) where parent_id is null and blocking and completed_at is null and deleted_at is null;

create table uat_private.review_reaction (
  comment_id uuid not null references uat_private.review_comment(id) on delete cascade,
  user_id uuid not null,
  emoji text not null check(length(emoji) between 1 and 16),
  created_at timestamptz not null default statement_timestamp(),
  primary key(comment_id,user_id,emoji)
);

create table uat_private.review_attachment (
  id uuid primary key,
  scope_id uuid not null references uat_private.review_scope(id) on delete cascade,
  comment_id uuid references uat_private.review_comment(id),
  owner_id uuid not null,
  path text not null unique,
  filename text not null,
  mime_type text not null,
  byte_size bigint not null check(byte_size between 1 and 52428800),
  sha256_hex text not null check(sha256_hex ~ '^[a-f0-9]{64}$'),
  state text not null default 'reserved' check(state in ('reserved','committed','abandoned','deleted')),
  created_at timestamptz not null default statement_timestamp(),
  committed_at timestamptz
);
create index review_attachment_scope on uat_private.review_attachment(scope_id,state);

create table uat_private.review_event (
  cursor bigint generated always as identity primary key,
  scope_id uuid not null references uat_private.review_scope(id) on delete cascade,
  actor_id uuid not null,
  type text not null,
  comment_id uuid,
  detail jsonb not null default '{}',
  created_at timestamptz not null default statement_timestamp()
);
create index review_event_scope_cursor on uat_private.review_event(scope_id,cursor);

create table uat_private.review_receipt (
  actor_id uuid not null,
  request_id uuid not null,
  fingerprint text not null,
  result jsonb,
  created_at timestamptz not null default statement_timestamp(),
  primary key(actor_id,request_id)
);

create table uat_private.review_cursor (
  scope_id uuid not null references uat_private.review_scope(id) on delete cascade,
  user_id uuid not null,
  event_cursor bigint not null default 0 check(event_cursor >= 0),
  updated_at timestamptz not null default statement_timestamp(),
  primary key(scope_id,user_id)
);

alter table uat_private.review_scope enable row level security;
alter table uat_private.review_comment enable row level security;
alter table uat_private.review_reaction enable row level security;
alter table uat_private.review_attachment enable row level security;
alter table uat_private.review_event enable row level security;
alter table uat_private.review_receipt enable row level security;
alter table uat_private.review_cursor enable row level security;

revoke all on uat_private.review_scope,uat_private.review_comment,uat_private.review_reaction,
  uat_private.review_attachment,uat_private.review_event,uat_private.review_receipt,
  uat_private.review_cursor from public,anon,authenticated,service_role;
revoke all on sequence uat_private.review_comment_ordinal_seq,uat_private.review_event_cursor_seq
  from public,anon,authenticated,service_role;

create function uat_private.review_scope_identity_guard() returns trigger
language plpgsql set search_path='' as $$
begin
  if row(old.project_id,old.stage_id,old.submission_id,old.round_id,old.artifact_id,old.revision_number,old.editor_id)
    is distinct from row(new.project_id,new.stage_id,new.submission_id,new.round_id,new.artifact_id,new.revision_number,new.editor_id) then
    raise exception 'review_scope_identity_immutable' using errcode='23000';
  end if;
  return new;
end $$;
create trigger review_scope_identity before update on uat_private.review_scope
  for each row execute function uat_private.review_scope_identity_guard();

create function uat_private.review_project(s uat_private.review_scope) returns uat_private.workflow_project
language sql stable set search_path='' as $$
  select p from uat_private.workflow_project p where p.id=s.project_id
$$;

create function uat_private.review_access(s uat_private.review_scope,m public.uat_members) returns boolean
language sql stable set search_path='' as $$
  select coalesce(uat_private.wf_access(uat_private.review_project(s),m),false)
$$;

create function uat_private.review_moderates(s uat_private.review_scope,m public.uat_members) returns boolean
language sql stable set search_path='' as $$
  select coalesce(
    uat_private.wf_plans(uat_private.review_project(s),m)
    or (s.status='returned' and s.returned_owner_id=m.user_id)
    or (s.status='pending' and exists(
      select from jsonb_array_elements((uat_private.review_project(s)).runtime->'stages') stage,
        jsonb_array_elements(stage->'rounds') round,
        jsonb_array_elements(round->'slots') slot
      where round->>'id'=s.round_id::text and round->>'status'='pending'
        and slot->>'status'='pending' and slot->>'reviewer_id'=m.user_id::text
    )),false)
$$;

create function uat_private.review_capabilities(s uat_private.review_scope,m public.uat_members) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'create_root',uat_private.review_moderates(s,m) and s.status in ('pending','returned'),
    'reply',uat_private.review_access(s,m) and s.status in ('pending','returned'),
    'react',uat_private.review_access(s,m),
    'complete_root',uat_private.review_moderates(s,m) and s.status in ('pending','returned'),
    'decide',uat_private.review_moderates(s,m) and s.status='pending',
    'edit_fields',uat_private.wf_plans(uat_private.review_project(s),m),
    'download',uat_private.review_access(s,m)
  )
$$;

create function uat_private.review_comment_json(c uat_private.review_comment,viewer uuid) returns jsonb
language sql stable set search_path='' as $$
  select (to_jsonb(c)-'scope_id'-'ordinal')
    ||jsonb_build_object(
      'body',case when c.deleted_at is null then c.body else null end,
      'annotation',case when c.deleted_at is null then c.annotation else null end,
      'reactions',coalesce((
        select jsonb_agg(jsonb_build_object('emoji',x.emoji,'count',x.count,'reacted',x.reacted) order by x.emoji)
        from (
          select r.emoji,count(*)::integer as count,bool_or(r.user_id=viewer) as reacted
          from uat_private.review_reaction r where r.comment_id=c.id group by r.emoji
        ) x
      ),'[]')
    )
$$;

create function uat_private.review_body(value jsonb) returns text
language sql immutable set search_path='' as $$
  select case when jsonb_typeof(value)='string' and length(btrim(value#>>'{}')) between 1 and 8000
    then btrim(value#>>'{}') end
$$;

create function uat_private.review_annotation_valid(value jsonb) returns boolean
language sql immutable set search_path='' as $$
  select value is null or value='null'::jsonb or (
    jsonb_typeof(value)='object' and octet_length(value::text)<=32768
    and coalesce(value->>'type','') in ('point','rect','freehand')
  )
$$;

create function uat_private.review_media_probe_valid(value jsonb) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(
    jsonb_typeof(value)='object'
    and value->>'container'='mp4'
    and value->>'video_codec'='h264'
    and coalesce(value->>'audio_codec','') in ('','aac')
    and jsonb_typeof(value->'width')='number' and (value->>'width')::integer between 1 and 3840
    and jsonb_typeof(value->'height')='number' and (value->>'height')::integer between 1 and 2160
    and jsonb_typeof(value->'fps_num')='number' and (value->>'fps_num')::integer between 1 and 120000
    and jsonb_typeof(value->'fps_den')='number' and (value->>'fps_den')::integer between 1 and 100000
    and ((value->>'fps_num')::numeric/(value->>'fps_den')::numeric)<=120
    and value->'constant_frame_rate'='true'::jsonb
    and jsonb_typeof(value->'duration_ms')='number' and (value->>'duration_ms')::bigint between 1 and 14400000,
    false
  )
$$;

create function public.uat_review_media_reserve(
  target_project uuid,target_stage uuid,artifact_id uuid,filename text,byte_size bigint,sha256_hex text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); p uat_private.workflow_project; a uat_private.workflow_artifact;
begin
  select * into p from uat_private.workflow_project where id=target_project for update;
  if not found or not uat_private.wf_upload(p,target_stage,m.user_id,m) then perform uat_private.wf_forbidden(); end if;
  if artifact_id is null then perform uat_private.wf_invalid('id','Supply a media artifact UUID'); end if;
  if filename is null or length(filename) not between 5 and 255 or filename<>btrim(filename)
    or filename ~ '[[:cntrl:]/]' or strpos(filename,chr(92))>0 or filename !~* '\.mp4$' then
    perform uat_private.wf_invalid('filename','Choose a safe MP4 filename');
  end if;
  if byte_size is null or byte_size not between 1 and 2147483648 then
    perform uat_private.wf_invalid('byte_size','Review videos must be 1 byte to 2 GiB');
  end if;
  if sha256_hex is not null then perform uat_private.wf_invalid('sha256_hex','The LAN Media Agent supplies the authoritative SHA-256 digest'); end if;
  insert into uat_private.workflow_artifact(
    id,project_id,stage_id,owner_id,path,filename,mime_type,byte_size,sha256_hex,storage_kind,media_state
  ) values(
    artifact_id,p.id,target_stage,m.user_id,'lan/'||p.id||'/'||artifact_id,filename,'video/mp4',byte_size,sha256_hex,'lan','reserved'
  ) on conflict do nothing;
  select * into a from uat_private.workflow_artifact where id=artifact_id;
  if a.project_id<>p.id or a.stage_id<>target_stage or a.owner_id<>m.user_id or a.filename<>filename
    or a.mime_type<>'video/mp4' or a.byte_size<>byte_size or a.sha256_hex is not null or a.storage_kind<>'lan' then
    perform uat_private.wf_conflict();
  end if;
  return uat_private.wf_metadata(a,p,m);
end $$;

create function public.uat_review_media_commit(
  target_artifact uuid,commit_id uuid,verified_sha256_hex text,verified_byte_size bigint,probe jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare a uat_private.workflow_artifact;
  worker_key text:=nullif(current_setting('request.headers',true),'')::jsonb->>'x-review-media-key';
begin
  if worker_key is null or not exists(
    select from uat_private.account_setup_worker w where w.id
      and w.key_digest=encode(extensions.digest(worker_key,'sha256'),'hex')
  ) then perform uat_private.wf_forbidden(); end if;
  if commit_id is null then perform uat_private.wf_invalid('commit_id','Supply a commit UUID'); end if;
  if verified_sha256_hex is null or verified_sha256_hex !~ '^[a-f0-9]{64}$' then perform uat_private.wf_invalid('sha256_hex','Supply the Agent SHA-256 digest'); end if;
  if not uat_private.review_media_probe_valid(probe) then
    perform uat_private.wf_invalid('media','Use MP4/H.264, optional AAC, CFR up to 120 fps, 3840×2160 and four hours');
  end if;
  select * into a from uat_private.workflow_artifact where id=target_artifact for update;
  if not found or a.storage_kind<>'lan' then perform uat_private.wf_forbidden(); end if;
  if a.byte_size is distinct from verified_byte_size then
    perform uat_private.wf_invalid('artifact','Stored bytes differ from the reservation');
  end if;
  if a.media_state='committed' then
    if a.media_commit_id=commit_id and a.media_probe=probe and a.sha256_hex=verified_sha256_hex then return to_jsonb(a)-'submitted'; end if;
    perform uat_private.wf_conflict();
  end if;
  if a.media_state<>'reserved' then perform uat_private.wf_conflict(); end if;
  update uat_private.workflow_artifact set uploaded=true,sha256_hex=verified_sha256_hex,media_state='committed',media_commit_id=commit_id,
    media_probe=probe,media_committed_at=statement_timestamp() where id=a.id returning * into a;
  return to_jsonb(a)-'submitted';
end $$;

create function uat_private.review_guard_workflow_update() returns trigger
language plpgsql set search_path='' as $$
declare s uat_private.review_scope; approved_now boolean;
begin
  if old.runtime is not distinct from new.runtime then return new; end if;
  for s in select * from uat_private.review_scope where project_id=new.id and status='pending' loop
    select exists(
      select from jsonb_array_elements(new.runtime->'stages') new_stage,
        jsonb_array_elements(new_stage->'rounds') new_round,
        jsonb_array_elements(new_round->'slots') new_slot
      where new_round->>'id'=s.round_id::text and new_slot->>'status'='approved'
        and not exists(
          select from jsonb_array_elements(old.runtime->'stages') old_stage,
            jsonb_array_elements(old_stage->'rounds') old_round,
            jsonb_array_elements(old_round->'slots') old_slot
          where old_round->>'id'=s.round_id::text and old_slot->>'id'=new_slot->>'id'
            and old_slot->>'status'='approved'
        )
    ) into approved_now;
    if approved_now then
      perform 1 from uat_private.review_scope where id=s.id for update;
      if exists(select from uat_private.review_comment c where c.scope_id=s.id and c.parent_id is null
        and c.blocking and c.completed_at is null and c.deleted_at is null) then
        perform uat_private.wf_invalid('review_comments','Complete all blocking comments before approval');
      end if;
    end if;
  end loop;
  return new;
end $$;
create trigger review_guard_workflow before update of runtime on uat_private.workflow_project
  for each row execute function uat_private.review_guard_workflow_update();

create function uat_private.review_sync_workflow_update() returns trigger
language plpgsql set search_path='' as $$
declare stage_item jsonb; submission_item jsonb; round_item jsonb; artifact uat_private.workflow_artifact;
  scope_row uat_private.review_scope; video_count integer; rejected_slot jsonb;
begin
  for stage_item in select * from jsonb_array_elements(new.runtime->'stages') loop
    for submission_item in select * from jsonb_array_elements(stage_item->'submissions') loop
      if not exists(select from uat_private.review_scope rs where rs.project_id=new.id
        and rs.stage_id=uat_private.wf_uuid(stage_item->>'id')
        and rs.submission_id=uat_private.wf_uuid(submission_item->>'id')) then
        select count(*),min(a.id::text)::uuid into video_count,artifact.id
        from uat_private.workflow_artifact a
        where a.project_id=new.id and a.stage_id=uat_private.wf_uuid(stage_item->>'id')
          and (submission_item->'artifact_ids') ? a.id::text
          and a.storage_kind='lan' and a.mime_type='video/mp4';
        if video_count>1 then perform uat_private.wf_invalid('artifact_ids','Submit exactly one reviewable LAN MP4'); end if;
        if video_count=1 then
          select * into artifact from uat_private.workflow_artifact where id=artifact.id;
          if not artifact.uploaded or artifact.media_state<>'committed' then
            perform uat_private.wf_invalid('artifact_ids','Wait for the LAN review video to finish inspection');
          end if;
          select r into round_item from jsonb_array_elements(stage_item->'rounds') r
            where r->>'revision_id'=submission_item->>'id';
          if round_item is null then perform uat_private.wf_conflict(); end if;
          update uat_private.review_scope set status='superseded',updated_at=statement_timestamp()
            where project_id=new.id and stage_id=uat_private.wf_uuid(stage_item->>'id')
              and status in ('pending','returned');
          insert into uat_private.review_scope(project_id,stage_id,submission_id,round_id,artifact_id,revision_number,editor_id)
          values(new.id,uat_private.wf_uuid(stage_item->>'id'),uat_private.wf_uuid(submission_item->>'id'),
            uat_private.wf_uuid(round_item->>'id'),artifact.id,(submission_item->>'revision')::integer,
            uat_private.wf_uuid(submission_item->>'submitted_by'));
        end if;
      end if;
    end loop;
  end loop;
  for scope_row in select * from uat_private.review_scope where project_id=new.id loop
    select r into round_item from jsonb_array_elements(new.runtime->'stages') st,
      jsonb_array_elements(st->'rounds') r where r->>'id'=scope_row.round_id::text;
    if round_item->>'status'='returned' and scope_row.status='pending' then
      select slot into rejected_slot from jsonb_array_elements(round_item->'slots') slot where slot->>'status'='rejected';
      update uat_private.review_scope set status='returned',returned_slot_id=uat_private.wf_uuid(rejected_slot->>'id'),
        returned_owner_id=uat_private.wf_uuid(rejected_slot->>'reviewer_id'),updated_at=statement_timestamp()
        where id=scope_row.id;
    elsif round_item->>'status'='approved' and scope_row.status='pending' then
      update uat_private.review_scope set status='approved',updated_at=statement_timestamp() where id=scope_row.id;
    end if;
  end loop;
  return new;
end $$;
create trigger review_sync_workflow after update of runtime on uat_private.workflow_project
  for each row execute function uat_private.review_sync_workflow_update();

create function uat_private.review_snapshot_for(s uat_private.review_scope,m public.uat_members,
  root_after bigint,root_limit integer,reply_limit integer) returns jsonb
language plpgsql stable set search_path='' as $$
declare roots jsonb; has_more boolean; next_after bigint; cursor_value bigint;
begin
  with selected as materialized (
    select c from uat_private.review_comment c where c.scope_id=s.id and c.parent_id is null
      and c.ordinal>root_after order by c.ordinal limit root_limit+1
  ), page as (
    select (c).* from selected order by (c).ordinal limit root_limit
  )
  select coalesce(jsonb_agg(
    uat_private.review_comment_json(p,m.user_id)||jsonb_build_object(
      'replies',coalesce((select jsonb_agg(uat_private.review_comment_json(reply,m.user_id) order by reply.ordinal)
        from (select r.* from uat_private.review_comment r where r.scope_id=s.id and r.parent_id=p.id
          order by r.ordinal limit reply_limit) reply),'[]'),
      'reply_count',(select count(*) from uat_private.review_comment r where r.scope_id=s.id and r.parent_id=p.id)
    ) order by p.ordinal
  ),'[]'),exists(select from selected offset root_limit),max(p.ordinal)
  into roots,has_more,next_after from page p;
  select coalesce((select rc.event_cursor from uat_private.review_cursor rc
    where rc.scope_id=s.id and rc.user_id=m.user_id),0) into cursor_value;
  return jsonb_build_object(
    'scope',(to_jsonb(s)-'editor_id')||jsonb_build_object('media',(
      select (to_jsonb(a)-'submitted'-'media_commit_id') from uat_private.workflow_artifact a where a.id=s.artifact_id
    )),
    'capabilities',uat_private.review_capabilities(s,m),
    'roots',roots,'has_more_roots',coalesce(has_more,false),'next_root_after',next_after,
    'unread_count',(select count(*) from uat_private.review_event e where e.scope_id=s.id and e.cursor>cursor_value),
    'read_cursor',cursor_value
  );
end $$;

create function public.uat_review_snapshot(target_scope uuid,root_after bigint default 0,root_limit integer default 50,reply_limit integer default 20) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope;
begin
  if root_after is null or root_after<0 or root_limit is null or root_limit not between 1 and 200
    or reply_limit is null or reply_limit not between 0 and 100 then
    perform uat_private.wf_invalid('pagination','Use bounded review pagination');
  end if;
  select * into s from uat_private.review_scope where id=target_scope;
  if not found or not uat_private.review_access(s,m) then perform uat_private.wf_forbidden(); end if;
  return uat_private.review_snapshot_for(s,m,root_after,root_limit,reply_limit);
end $$;

create function public.uat_review_resolve(target_project uuid,target_submission uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope;
begin
  select * into s from uat_private.review_scope where project_id=target_project and submission_id=target_submission;
  if not found or not uat_private.review_access(s,m) then perform uat_private.wf_forbidden(); end if;
  return uat_private.review_snapshot_for(s,m,0,50,20);
end $$;

create function public.uat_review_delta(target_scope uuid,after_cursor bigint,page_size integer default 100) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope; events jsonb; more boolean; next_cursor bigint;
begin
  if after_cursor is null or after_cursor<0 or page_size is null or page_size not between 1 and 200 then
    perform uat_private.wf_invalid('pagination','Use a cursor and page size from 1 to 200');
  end if;
  select * into s from uat_private.review_scope where id=target_scope;
  if not found or not uat_private.review_access(s,m) then perform uat_private.wf_forbidden(); end if;
  with selected as materialized (
    select e from uat_private.review_event e where e.scope_id=s.id and e.cursor>after_cursor order by e.cursor limit page_size+1
  ), page as (select (e).* from selected order by (e).cursor limit page_size)
  select coalesce(jsonb_agg(to_jsonb(p)-'scope_id'-'detail' order by p.cursor),'[]'),
    exists(select from selected offset page_size),max(p.cursor) into events,more,next_cursor from page p;
  return jsonb_build_object('events',events,'has_more',coalesce(more,false),'next_cursor',coalesce(next_cursor,after_cursor),
    'scope_version',s.version,'event_cursor',s.event_cursor);
end $$;

create function public.uat_review_hydrate(target_scope uuid,ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope; comments jsonb;
begin
  if ids is null or cardinality(ids) not between 1 and 100 or cardinality(ids)<>(select count(distinct x) from unnest(ids) x) then
    perform uat_private.wf_invalid('ids','Hydrate 1 to 100 unique comments');
  end if;
  select * into s from uat_private.review_scope where id=target_scope;
  if not found or not uat_private.review_access(s,m) then perform uat_private.wf_forbidden(); end if;
  if (select count(*) from uat_private.review_comment c where c.scope_id=s.id and c.id=any(ids))<>cardinality(ids) then
    perform uat_private.wf_forbidden();
  end if;
  select jsonb_agg(uat_private.review_comment_json(c,m.user_id) order by c.ordinal) into comments
    from uat_private.review_comment c where c.scope_id=s.id and c.id=any(ids);
  return jsonb_build_object('comments',coalesce(comments,'[]'),'scope_version',s.version,'event_cursor',s.event_cursor);
end $$;

create function public.uat_review_mutate(target_scope uuid,expected_version bigint,operation text,payload jsonb,mutation_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope; c uat_private.review_comment; parent uat_private.review_comment;
  fingerprint text; prior_fingerprint text; prior_result jsonb; is_new boolean; output_result jsonb; body_text text;
  event_type text; event_comment uuid; event_detail jsonb:='{}'; new_cursor bigint; active boolean; emoji_text text;
begin
  if target_scope is null or expected_version is null or expected_version<0 or mutation_request_id is null
    or jsonb_typeof(payload) is distinct from 'object' or octet_length(payload::text)>65536 then
    perform uat_private.wf_invalid('payload','Supply a bounded review mutation, version and request UUID');
  end if;
  fingerprint:=encode(extensions.digest(jsonb_build_array(target_scope,expected_version,operation,payload)::text,'sha256'),'hex');
  insert into uat_private.review_receipt(actor_id,request_id,fingerprint) values(m.user_id,mutation_request_id,fingerprint) on conflict do nothing;
  is_new:=found;
  if not is_new then
    select r.fingerprint,r.result into prior_fingerprint,prior_result from uat_private.review_receipt r
      where r.actor_id=m.user_id and r.request_id=mutation_request_id for update;
    if prior_fingerprint is distinct from fingerprint then perform uat_private.wf_conflict(); end if;
    if prior_result is not null then return prior_result; end if;
  end if;
  select * into s from uat_private.review_scope where id=target_scope for update;
  if not found or not uat_private.review_access(s,m) then perform uat_private.wf_forbidden(); end if;
  if s.version<>expected_version then perform uat_private.wf_conflict(); end if;

  if operation='root' then
    if not (uat_private.review_capabilities(s,m)->>'create_root')::boolean then perform uat_private.wf_forbidden(); end if;
    body_text:=uat_private.review_body(payload->'body');
    if uat_private.wf_uuid(payload->>'id') is null or body_text is null then perform uat_private.wf_invalid('comment','Supply a comment UUID and body'); end if;
    if jsonb_typeof(payload->'frame_ms')<>'number' or (payload->>'frame_ms')::bigint<0
      or jsonb_typeof(payload->'frame_index')<>'number' or (payload->>'frame_index')::bigint<0 then
      perform uat_private.wf_invalid('frame','Supply a non-negative frame time and index');
    end if;
    if not uat_private.review_annotation_valid(payload->'annotation') then perform uat_private.wf_invalid('annotation','Supply a bounded point, rectangle or freehand annotation'); end if;
    insert into uat_private.review_comment(id,scope_id,author_id,author_name,body,frame_ms,frame_index,annotation,blocking)
    values(uat_private.wf_uuid(payload->>'id'),s.id,m.user_id,m.full_name,body_text,(payload->>'frame_ms')::bigint,
      (payload->>'frame_index')::bigint,payload->'annotation',coalesce((payload->>'blocking')::boolean,true)) returning * into c;
    event_type:='comment_created';event_comment:=c.id;output_result:=jsonb_build_object('comment',uat_private.review_comment_json(c,m.user_id));
  elsif operation='reply' then
    if not (uat_private.review_capabilities(s,m)->>'reply')::boolean then perform uat_private.wf_forbidden(); end if;
    body_text:=uat_private.review_body(payload->'body');
    select * into parent from uat_private.review_comment where id=uat_private.wf_uuid(payload->>'parent_id') and scope_id=s.id and parent_id is null and deleted_at is null;
    if uat_private.wf_uuid(payload->>'id') is null or body_text is null or parent.id is null then perform uat_private.wf_invalid('reply','Reply to a current root with a body'); end if;
    insert into uat_private.review_comment(id,scope_id,parent_id,author_id,author_name,body,frame_ms,frame_index,blocking)
    values(uat_private.wf_uuid(payload->>'id'),s.id,parent.id,m.user_id,m.full_name,body_text,parent.frame_ms,parent.frame_index,false) returning * into c;
    event_type:='reply_created';event_comment:=c.id;event_detail:=jsonb_build_object('parent_id',parent.id);
    output_result:=jsonb_build_object('comment',uat_private.review_comment_json(c,m.user_id));
  elsif operation in ('edit','delete') then
    select * into c from uat_private.review_comment where id=uat_private.wf_uuid(payload->>'comment_id') and scope_id=s.id for update;
    if c.id is null then perform uat_private.wf_forbidden(); end if;
    if c.author_id<>m.user_id or c.deleted_at is not null then perform uat_private.wf_forbidden(); end if;
    if operation='edit' then
      body_text:=uat_private.review_body(payload->'body');
      if body_text is null then perform uat_private.wf_invalid('body','Enter a comment body'); end if;
      update uat_private.review_comment set body=body_text,edited_at=statement_timestamp(),updated_at=statement_timestamp(),version=version+1
        where id=c.id returning * into c;event_type:='comment_edited';
    else
      update uat_private.review_comment set body=null,annotation=null,deleted_at=statement_timestamp(),deleted_by=m.user_id,
        updated_at=statement_timestamp(),version=version+1 where id=c.id returning * into c;event_type:='comment_deleted';
    end if;
    event_comment:=c.id;output_result:=jsonb_build_object('comment',uat_private.review_comment_json(c,m.user_id));
  elsif operation in ('complete','reopen') then
    if not (uat_private.review_capabilities(s,m)->>'complete_root')::boolean then perform uat_private.wf_forbidden(); end if;
    select * into c from uat_private.review_comment where id=uat_private.wf_uuid(payload->>'comment_id') and scope_id=s.id and parent_id is null for update;
    if c.id is null or c.deleted_at is not null then perform uat_private.wf_forbidden(); end if;
    if operation='complete' then
      update uat_private.review_comment set completed_at=statement_timestamp(),completed_by=m.user_id,updated_at=statement_timestamp(),version=version+1
        where id=c.id and completed_at is null returning * into c;event_type:='comment_completed';
    else
      update uat_private.review_comment set completed_at=null,completed_by=null,updated_at=statement_timestamp(),version=version+1
        where id=c.id and completed_at is not null returning * into c;event_type:='comment_reopened';
    end if;
    if not found then perform uat_private.wf_conflict(); end if;
    event_comment:=c.id;output_result:=jsonb_build_object('comment',uat_private.review_comment_json(c,m.user_id));
  elsif operation='react' then
    if not (uat_private.review_capabilities(s,m)->>'react')::boolean then perform uat_private.wf_forbidden(); end if;
    select * into c from uat_private.review_comment where id=uat_private.wf_uuid(payload->>'comment_id') and scope_id=s.id;
    emoji_text:=payload->>'emoji';active:=coalesce((payload->>'active')::boolean,true);
    if c.id is null or c.deleted_at is not null or emoji_text is null or length(emoji_text) not between 1 and 16 then perform uat_private.wf_invalid('reaction','Choose a valid comment and emoji'); end if;
    if active then insert into uat_private.review_reaction(comment_id,user_id,emoji) values(c.id,m.user_id,emoji_text) on conflict do nothing;
    else delete from uat_private.review_reaction where comment_id=c.id and user_id=m.user_id and emoji=emoji_text; end if;
    event_type:='reaction_changed';event_comment:=c.id;event_detail:=jsonb_build_object('emoji',emoji_text,'active',active);
    output_result:=jsonb_build_object('comment_id',c.id,'emoji',emoji_text,'active',active);
  elsif operation='cursor' then
    if jsonb_typeof(payload->'event_cursor')<>'number' or (payload->>'event_cursor')::bigint<0 or (payload->>'event_cursor')::bigint>s.event_cursor then
      perform uat_private.wf_invalid('event_cursor','Use a current event cursor');
    end if;
    insert into uat_private.review_cursor(scope_id,user_id,event_cursor) values(s.id,m.user_id,(payload->>'event_cursor')::bigint)
      on conflict(scope_id,user_id) do update set event_cursor=greatest(uat_private.review_cursor.event_cursor,excluded.event_cursor),updated_at=statement_timestamp();
    output_result:=jsonb_build_object('scope_version',s.version,'event_cursor',s.event_cursor,
      'result',jsonb_build_object('event_cursor',(select event_cursor from uat_private.review_cursor where scope_id=s.id and user_id=m.user_id)));
    update uat_private.review_receipt rr set result=output_result where rr.actor_id=m.user_id and rr.request_id=mutation_request_id;
    return output_result;
  else
    perform uat_private.wf_invalid('operation','Unknown review operation');
  end if;

  insert into uat_private.review_event(scope_id,actor_id,type,comment_id,detail)
    values(s.id,m.user_id,event_type,event_comment,event_detail) returning cursor into new_cursor;
  update uat_private.review_scope set version=version+1,event_cursor=new_cursor,updated_at=statement_timestamp()
    where id=s.id returning * into s;
  output_result:=jsonb_build_object('scope_version',s.version,'event_cursor',s.event_cursor,'result',output_result);
  update uat_private.review_receipt rr set result=output_result where rr.actor_id=m.user_id and rr.request_id=mutation_request_id;
  return output_result;
end $$;

-- Production release uses an audited static privilege boundary.
revoke all on all functions in schema uat_private from public, anon, authenticated, service_role;
revoke all on function public.uat_review_media_reserve(uuid,uuid,uuid,text,bigint,text),
  public.uat_review_snapshot(uuid,bigint,integer,integer), public.uat_review_resolve(uuid,uuid),
  public.uat_review_delta(uuid,bigint,integer), public.uat_review_hydrate(uuid,uuid[]),
  public.uat_review_mutate(uuid,bigint,text,jsonb,uuid),
  public.uat_review_media_commit(uuid,uuid,text,bigint,jsonb)
from public, anon, authenticated, service_role;
grant execute on function public.uat_review_media_reserve(uuid,uuid,uuid,text,bigint,text),
  public.uat_review_snapshot(uuid,bigint,integer,integer), public.uat_review_resolve(uuid,uuid),
  public.uat_review_delta(uuid,bigint,integer), public.uat_review_hydrate(uuid,uuid[]),
  public.uat_review_mutate(uuid,bigint,text,jsonb,uuid)
to authenticated;
grant execute on function public.uat_review_media_commit(uuid,uuid,text,bigint,jsonb)
to anon, authenticated;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (34,'289ade5e869e8c5ac72f4ffab72bc2123988dcc9ec72180f183760691ab7ee90','supabase/migrations/20261130100033_production_line_033.sql','de18264300fd534c53b00462494427d281828a5416071b6eb939fa6060cf1402');
commit;
