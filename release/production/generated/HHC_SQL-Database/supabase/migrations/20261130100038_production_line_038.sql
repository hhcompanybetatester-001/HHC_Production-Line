begin;
-- Close final UAT lifecycle races: an expired Agent callback arbitrates against
-- cloud commit under the artifact row lock, and discussion rights follow the
-- exact Editor/current-reviewer/returned-reviewer/planner matrix.

create unique index review_scope_one_revision_per_artifact on uat_private.review_scope(artifact_id);

create or replace function public.uat_review_media_reserve(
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
    artifact_id,p.id,target_stage,m.user_id,'lan/'||p.id||'/'||artifact_id,filename,'video/mp4',byte_size,null,'lan','reserved'
  ) on conflict do nothing;
  select * into a from uat_private.workflow_artifact where id=artifact_id;
  if a.project_id<>p.id or a.stage_id<>target_stage or a.owner_id<>m.user_id or a.filename<>filename
    or a.mime_type<>'video/mp4' or a.byte_size<>byte_size or a.storage_kind<>'lan'
    or not ((a.media_state='reserved' and not a.uploaded and a.sha256_hex is null)
      or (a.media_state='committed' and a.uploaded and a.sha256_hex ~ '^[a-f0-9]{64}$')
      or (a.media_state='expired' and not a.uploaded and a.sha256_hex ~ '^[a-f0-9]{64}$')) then
    perform uat_private.wf_conflict();
  end if;
  return uat_private.wf_metadata(a,p,m);
end $$;

create function public.uat_review_media_expire(
  target_artifact uuid,commit_id uuid,verified_sha256_hex text,verified_byte_size bigint
) returns jsonb language plpgsql security definer set search_path='' as $$
declare a uat_private.workflow_artifact;
  worker_key text:=nullif(current_setting('request.headers',true),'')::jsonb->>'x-review-media-key';
begin
  if worker_key is null or not exists(select from uat_private.account_setup_worker w where w.id
    and w.key_digest=encode(extensions.digest(worker_key,'sha256'),'hex')) then perform uat_private.wf_forbidden(); end if;
  if target_artifact is null or commit_id is null or verified_sha256_hex is null
    or verified_sha256_hex !~ '^[a-f0-9]{64}$' or verified_byte_size is null or verified_byte_size<1 then
    perform uat_private.wf_invalid('commit','Supply the expired verified receipt identity');
  end if;
  select * into a from uat_private.workflow_artifact where id=target_artifact for update;
  if not found or a.storage_kind<>'lan' or a.byte_size is distinct from verified_byte_size then perform uat_private.wf_forbidden(); end if;
  if a.media_state='committed' then
    if a.media_commit_id=commit_id and a.sha256_hex=verified_sha256_hex then return to_jsonb(a)-'submitted'; end if;
    perform uat_private.wf_conflict();
  end if;
  if a.media_state='expired' then
    if a.media_commit_id=commit_id then return to_jsonb(a)-'submitted'; end if;
    perform uat_private.wf_conflict();
  end if;
  if a.media_state<>'reserved' then perform uat_private.wf_conflict(); end if;
  update uat_private.workflow_artifact set media_state='expired',media_commit_id=commit_id,sha256_hex=verified_sha256_hex
    where id=a.id returning * into a;
  return to_jsonb(a)-'submitted';
end $$;

create or replace function uat_private.review_capabilities(s uat_private.review_scope,m public.uat_members) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'create_root',s.status='pending' and uat_private.review_moderates(s,m),
    'reply',s.status in ('pending','returned') and (s.editor_id=m.user_id or uat_private.review_moderates(s,m)),
    'react',s.status in ('pending','returned') and (s.editor_id=m.user_id or uat_private.review_moderates(s,m)),
    'complete_root',s.status in ('pending','returned') and uat_private.review_moderates(s,m),
    'decide',s.status='pending' and exists(
      select from jsonb_array_elements((uat_private.review_project(s)).runtime->'stages') stage,
        jsonb_array_elements(stage->'rounds') round,
        jsonb_array_elements(round->'slots') slot
      where stage->>'id'=s.stage_id::text and round->>'id'=s.round_id::text
        and round->>'status'='pending' and slot->>'status'='pending' and slot->>'reviewer_id'=m.user_id::text
    ),
    'edit_fields',s.status in ('pending','returned') and uat_private.wf_plans(uat_private.review_project(s),m),
    'download',uat_private.review_access(s,m)
  )
$$;

create function uat_private.review_comment_lifecycle_guard() returns trigger
language plpgsql set search_path='' as $$
declare s uat_private.review_scope; m public.uat_members:=uat_private.require_planner_tab('w');
begin
  select * into s from uat_private.review_scope where id=new.scope_id;
  if not found or not uat_private.review_access(s,m) then perform uat_private.wf_forbidden(); end if;
  if tg_op='INSERT' then
    if new.parent_id is null and not (uat_private.review_capabilities(s,m)->>'create_root')::boolean then perform uat_private.wf_forbidden(); end if;
    if new.parent_id is not null and not (uat_private.review_capabilities(s,m)->>'reply')::boolean then perform uat_private.wf_forbidden(); end if;
  elsif s.status not in ('pending','returned') then perform uat_private.wf_forbidden(); end if;
  return new;
end $$;
create trigger review_comment_lifecycle before insert or update on uat_private.review_comment
  for each row execute function uat_private.review_comment_lifecycle_guard();

create function uat_private.review_reaction_lifecycle_guard() returns trigger
language plpgsql set search_path='' as $$
declare s uat_private.review_scope; m public.uat_members:=uat_private.require_planner_tab('w'); row_value uat_private.review_reaction;
begin
  row_value:=case when tg_op='DELETE' then old else new end;
  select s0.* into s from uat_private.review_scope s0 join uat_private.review_comment c on c.scope_id=s0.id where c.id=row_value.comment_id;
  if not found or not uat_private.review_access(s,m) or not (uat_private.review_capabilities(s,m)->>'react')::boolean then perform uat_private.wf_forbidden(); end if;
  return row_value;
end $$;
create trigger review_reaction_lifecycle before insert or delete on uat_private.review_reaction
  for each row execute function uat_private.review_reaction_lifecycle_guard();

create function uat_private.review_attachment_lifecycle_guard() returns trigger
language plpgsql security definer set search_path='' as $$
declare s uat_private.review_scope; c uat_private.review_comment; m public.uat_members;
begin
  if tg_op='UPDATE' and not (old.state='reserved' and new.state='committed') then return new; end if;
  m:=uat_private.require_planner_tab('w');
  select * into s from uat_private.review_scope where id=new.scope_id;
  select * into c from uat_private.review_comment where id=new.comment_id and scope_id=new.scope_id;
  if s.id is null or c.id is null or c.deleted_at is not null or new.owner_id<>m.user_id
    or s.status not in ('pending','returned') or not uat_private.review_access(s,m)
    or not (uat_private.review_capabilities(s,m)->>'reply')::boolean then
    perform uat_private.wf_forbidden();
  end if;
  return new;
end $$;
create trigger review_attachment_lifecycle before insert or update of state on uat_private.review_attachment
  for each row execute function uat_private.review_attachment_lifecycle_guard();

create function uat_private.review_comment_attachment_tombstone() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.deleted_at is null and new.deleted_at is not null then
    update uat_private.review_attachment set state='abandoned',cleanup_last_attempt_at=null,cleanup_error=null
      where comment_id=new.id and state in ('reserved','committed');
  end if;
  return new;
end $$;
create trigger review_comment_attachment_tombstone after update of deleted_at on uat_private.review_comment
  for each row execute function uat_private.review_comment_attachment_tombstone();

create or replace function public.uat_review_attachment_read(target_attachment uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope;
  a uat_private.review_attachment; c uat_private.review_comment;
begin
  select * into a from uat_private.review_attachment where id=target_attachment;
  select * into s from uat_private.review_scope where id=a.scope_id;
  select * into c from uat_private.review_comment where id=a.comment_id and scope_id=a.scope_id;
  if a.id is null or s.id is null or c.id is null or c.deleted_at is not null or not uat_private.review_access(s,m)
    or not (a.state='committed' or (a.state='reserved' and a.owner_id=m.user_id and s.status in ('pending','returned')
      and (uat_private.review_capabilities(s,m)->>'reply')::boolean)) then
    perform uat_private.wf_forbidden();
  end if;
  return to_jsonb(a);
end $$;

create or replace function public.uat_review_attachment_storage_allowed(bucket text,object_name text,access_mode text) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members; s uat_private.review_scope; a uat_private.review_attachment; c uat_private.review_comment;
begin
  if bucket is distinct from 'uat-review-attachments' then return false; end if;
  m:=uat_private.require_planner_tab('w');
  select * into a from uat_private.review_attachment where path=object_name;
  if not found then return false; end if;
  select * into s from uat_private.review_scope where id=a.scope_id;
  select * into c from uat_private.review_comment where id=a.comment_id and scope_id=a.scope_id;
  if s.id is null or c.id is null or c.deleted_at is not null or not uat_private.review_access(s,m) then return false; end if;
  return case access_mode
    when 'insert' then a.state='reserved' and a.owner_id=m.user_id and s.status in ('pending','returned')
      and (uat_private.review_capabilities(s,m)->>'reply')::boolean
    when 'select' then a.state='committed' or (a.state='reserved' and a.owner_id=m.user_id
      and s.status in ('pending','returned') and (uat_private.review_capabilities(s,m)->>'reply')::boolean)
    else false end;
exception when insufficient_privilege or sqlstate 'PT401' then return false;
end $$;

create or replace function uat_private.review_comment_json(c uat_private.review_comment,viewer uuid) returns jsonb
language sql stable set search_path='' as $$
  select (to_jsonb(c)-'scope_id'-'ordinal')
    ||jsonb_build_object(
      'body',case when c.deleted_at is null then c.body else null end,
      'annotation',case when c.deleted_at is null then c.annotation else null end,
      'can_edit',c.deleted_at is null and c.author_id=viewer and exists(
        select from uat_private.review_scope s where s.id=c.scope_id and s.status in ('pending','returned')
      ),
      'attachments',coalesce((
        select jsonb_agg(jsonb_build_object(
          'id',a.id,'filename',a.filename,'mime_type',a.mime_type,
          'byte_size',a.byte_size,'committed_at',a.committed_at
        ) order by a.created_at,a.id)
        from uat_private.review_attachment a where a.comment_id=c.id and c.deleted_at is null and a.state='committed'
      ),'[]'::jsonb),
      'reactions',coalesce((
        select jsonb_agg(jsonb_build_object('emoji',x.emoji,'count',x.count,'reacted',x.reacted) order by x.emoji)
        from (
          select r.emoji,count(*)::integer as count,bool_or(r.user_id=viewer) as reacted
          from uat_private.review_reaction r where r.comment_id=c.id group by r.emoji
        ) x
      ),'[]'::jsonb)
    )
$$;

create or replace function public.uat_review_cleanup_candidates(batch_size integer) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  if batch_size is null or batch_size not between 1 and 100 then
    perform uat_private.wf_invalid('batch_size','Select 1 to 100 cleanup candidates');
  end if;
  with targets as materialized (
    select a.id from uat_private.review_attachment a
    where (a.state='reserved' and a.created_at<statement_timestamp()-interval '24 hours')
      or (a.state='abandoned' and (a.cleanup_last_attempt_at is null or a.cleanup_last_attempt_at<statement_timestamp()-interval '15 minutes'))
    order by a.created_at,a.id for update skip locked limit batch_size
  ), updated as (
    update uat_private.review_attachment a set state='abandoned',cleanup_attempts=a.cleanup_attempts+1,
      cleanup_last_attempt_at=statement_timestamp(),cleanup_error=null
    from targets t where a.id=t.id
    returning a.id,a.path,a.state,a.cleanup_attempts
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',u.id,'path',u.path,'state',u.state,'cleanup_attempts',u.cleanup_attempts)
    order by u.id),'[]') into result from updated u;
  return result;
end $$;

revoke all on function public.uat_review_media_expire(uuid,uuid,text,bigint) from public,anon,authenticated,service_role;
grant execute on function public.uat_review_media_expire(uuid,uuid,text,bigint) to anon,authenticated;
revoke all on function uat_private.review_comment_lifecycle_guard(),uat_private.review_reaction_lifecycle_guard(),
  uat_private.review_attachment_lifecycle_guard(),uat_private.review_comment_attachment_tombstone()
  from public,anon,authenticated,service_role;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (39,'db804febe41c71b91dd82af8c34fce1d137b0dfa5ef831400bc8ab8c8e1b2d74','supabase/migrations/20261130100038_production_line_038.sql','80e63b63da5444a3a627c6f2bb34e157925586feecaa9bb160fb43cdecd8c33f');
commit;
