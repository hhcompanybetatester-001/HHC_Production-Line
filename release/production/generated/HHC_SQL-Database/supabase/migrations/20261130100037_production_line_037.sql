begin;
-- Frame-accurate Review parity: safe Fields metadata, attachment projections,
-- and an authoritative decision lease for the current reviewer only.

alter table uat_private.review_scope
  add column fields jsonb not null default '{}'::jsonb,
  add constraint review_scope_fields_bounded check (
    jsonb_typeof(fields)='object' and octet_length(fields::text)<=16384
  );

create or replace function uat_private.review_capabilities(s uat_private.review_scope,m public.uat_members) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'create_root',uat_private.review_moderates(s,m) and s.status in ('pending','returned'),
    'reply',uat_private.review_access(s,m) and s.status in ('pending','returned'),
    'react',uat_private.review_access(s,m),
    'complete_root',uat_private.review_moderates(s,m) and s.status in ('pending','returned'),
    'decide',s.status='pending' and exists(
      select from jsonb_array_elements((uat_private.review_project(s)).runtime->'stages') stage,
        jsonb_array_elements(stage->'rounds') round,
        jsonb_array_elements(round->'slots') slot
      where stage->>'id'=s.stage_id::text and round->>'id'=s.round_id::text
        and round->>'status'='pending' and slot->>'status'='pending'
        and slot->>'reviewer_id'=m.user_id::text
    ),
    'edit_fields',uat_private.wf_plans(uat_private.review_project(s),m),
    'download',uat_private.review_access(s,m)
  )
$$;

create or replace function uat_private.review_comment_json(c uat_private.review_comment,viewer uuid) returns jsonb
language sql stable set search_path='' as $$
  select (to_jsonb(c)-'scope_id'-'ordinal')
    ||jsonb_build_object(
      'body',case when c.deleted_at is null then c.body else null end,
      'annotation',case when c.deleted_at is null then c.annotation else null end,
      'can_edit',c.deleted_at is null and c.author_id=viewer,
      'attachments',coalesce((
        select jsonb_agg(jsonb_build_object(
          'id',a.id,'filename',a.filename,'mime_type',a.mime_type,
          'byte_size',a.byte_size,'committed_at',a.committed_at
        ) order by a.created_at,a.id)
        from uat_private.review_attachment a where a.comment_id=c.id and a.state='committed'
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

create or replace function uat_private.review_snapshot_for(s uat_private.review_scope,m public.uat_members,
  root_after bigint,root_limit integer,reply_limit integer) returns jsonb
language plpgsql stable set search_path='' as $$
declare roots jsonb; has_more boolean; next_after bigint; cursor_value bigint; decision_value jsonb; project_row uat_private.workflow_project;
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
          order by r.ordinal limit reply_limit) reply),'[]'::jsonb),
      'reply_count',(select count(*) from uat_private.review_comment r where r.scope_id=s.id and r.parent_id=p.id)
    ) order by p.ordinal
  ),'[]'::jsonb),exists(select from selected offset root_limit),max(p.ordinal)
  into roots,has_more,next_after from page p;
  select coalesce((select rc.event_cursor from uat_private.review_cursor rc
    where rc.scope_id=s.id and rc.user_id=m.user_id),0) into cursor_value;
  project_row:=uat_private.review_project(s);
  if s.status='pending' then
    select jsonb_build_object(
      'slot_id',slot->>'id','project_version',project_row.version,
      'blocking_count',(select count(*) from uat_private.review_comment c where c.scope_id=s.id
        and c.parent_id is null and c.blocking and c.completed_at is null and c.deleted_at is null)
    ) into decision_value
    from jsonb_array_elements(project_row.runtime->'stages') stage,
      jsonb_array_elements(stage->'rounds') round,
      jsonb_array_elements(round->'slots') slot
    where stage->>'id'=s.stage_id::text and round->>'id'=s.round_id::text
      and round->>'status'='pending' and slot->>'status'='pending'
      and slot->>'reviewer_id'=m.user_id::text limit 1;
  end if;
  return jsonb_build_object(
    'scope',(to_jsonb(s)-'editor_id')||jsonb_build_object('media',(
      select (to_jsonb(a)-'submitted'-'media_commit_id') from uat_private.workflow_artifact a where a.id=s.artifact_id
    )),
    'capabilities',uat_private.review_capabilities(s,m),
    'decision',decision_value,
    'roots',roots,'has_more_roots',coalesce(has_more,false),'next_root_after',next_after,
    'unread_count',(select count(*) from uat_private.review_event e where e.scope_id=s.id and e.cursor>cursor_value),
    'read_cursor',cursor_value
  );
end $$;

create function public.uat_review_fields_update(
  target_scope uuid,expected_version bigint,fields jsonb,mutation_request_id uuid
) returns jsonb language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope;
  fingerprint text; prior_fingerprint text; prior_result jsonb; is_new boolean; new_cursor bigint; output_result jsonb;
begin
  if target_scope is null or expected_version is null or expected_version<0 or mutation_request_id is null
    or jsonb_typeof(fields) is distinct from 'object' or octet_length(fields::text)>16384
    or (select count(*) from jsonb_object_keys(fields))>50
    or exists(select from jsonb_each(fields) item where length(item.key) not between 1 and 80
      or jsonb_typeof(item.value) not in ('string','null')
      or (jsonb_typeof(item.value)='string' and length(item.value#>>'{}')>1000)) then
    perform uat_private.wf_invalid('fields','Use up to 50 bounded text Fields');
  end if;
  fingerprint:=encode(extensions.digest(jsonb_build_array(target_scope,expected_version,fields)::text,'sha256'),'hex');
  insert into uat_private.review_receipt(actor_id,request_id,fingerprint) values(m.user_id,mutation_request_id,fingerprint) on conflict do nothing;
  is_new:=found;
  if not is_new then
    select r.fingerprint,r.result into prior_fingerprint,prior_result from uat_private.review_receipt r
      where r.actor_id=m.user_id and r.request_id=mutation_request_id for update;
    if prior_fingerprint is distinct from fingerprint then perform uat_private.wf_conflict(); end if;
    if prior_result is not null then return prior_result; end if;
  end if;
  select * into s from uat_private.review_scope where id=target_scope for update;
  if not found or not uat_private.review_access(s,m) or not (uat_private.review_capabilities(s,m)->>'edit_fields')::boolean then
    perform uat_private.wf_forbidden();
  end if;
  if s.version<>expected_version then perform uat_private.wf_conflict(); end if;
  insert into uat_private.review_event(scope_id,actor_id,type,detail)
    values(s.id,m.user_id,'fields_changed',jsonb_build_object('keys',(select jsonb_agg(key order by key) from jsonb_object_keys(fields) key)))
    returning cursor into new_cursor;
  update uat_private.review_scope set fields=$3,version=version+1,event_cursor=new_cursor,updated_at=statement_timestamp()
    where id=s.id returning * into s;
  output_result:=jsonb_build_object('scope_version',s.version,'event_cursor',s.event_cursor,'result',jsonb_build_object('fields',s.fields));
  update uat_private.review_receipt set result=output_result where actor_id=m.user_id and request_id=mutation_request_id;
  return output_result;
end $$;

revoke all on function public.uat_review_fields_update(uuid,bigint,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.uat_review_fields_update(uuid,bigint,jsonb,uuid) to authenticated;

-- Match the LAN Agent's contain-fit limit for landscape and portrait 4K sources.
create or replace function uat_private.review_media_probe_valid(value jsonb) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(
    jsonb_typeof(value)='object'
    and value->>'container'='mp4' and value->>'video_codec'='h264'
    and coalesce(value->>'audio_codec','') in ('','aac')
    and jsonb_typeof(value->'width')='number' and (value->>'width')::integer between 1 and 3840
    and jsonb_typeof(value->'height')='number' and (value->>'height')::integer between 1 and 3840
    and least((value->>'width')::integer,(value->>'height')::integer)<=2160
    and greatest((value->>'width')::integer,(value->>'height')::integer)<=3840
    and jsonb_typeof(value->'fps_num')='number' and (value->>'fps_num')::integer between 1 and 120000
    and jsonb_typeof(value->'fps_den')='number' and (value->>'fps_den')::integer between 1 and 100000
    and ((value->>'fps_num')::numeric/(value->>'fps_den')::numeric)<=120
    and value->'constant_frame_rate'='true'::jsonb
    and jsonb_typeof(value->'duration_ms')='number' and (value->>'duration_ms')::bigint between 1 and 14400000,
    false
  )
$$;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (38,'ebe65c642e12346db95cb3a30e4ad7aa7d2664bebff5dd437169d3081e0b4081','supabase/migrations/20261130100037_production_line_037.sql','ae7ee1712b3d63a4ea119614cfb86f9766146e6541805db93cd60754ecc2d6d8');
commit;
