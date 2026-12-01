begin;
-- Make reviewable video an explicit workflow-stage contract and preserve the
-- authoritative LAN artifact identity on every submitted revision.

create function uat_private.review_video_config_valid(value jsonb) returns boolean
language sql immutable set search_path='' as $$
  select value is null or jsonb_typeof(value)='object' and
    (not value ? 'stages' or jsonb_typeof(value->'stages')='array' and not exists(
      select from jsonb_array_elements(value->'stages') stage
      where stage ? 'review_video' and jsonb_typeof(stage->'review_video')<>'boolean'
    ))
$$;
revoke all on function uat_private.review_video_config_valid(jsonb) from public,anon,authenticated,service_role;

alter table uat_private.workflow_project add constraint workflow_project_review_video_boolean
  check (uat_private.review_video_config_valid(config) and uat_private.review_video_config_valid(plan));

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
      or (a.media_state='committed' and a.uploaded and a.sha256_hex ~ '^[a-f0-9]{64}$')) then
    perform uat_private.wf_conflict();
  end if;
  return uat_private.wf_metadata(a,p,m);
end $$;

create or replace function uat_private.wf_submit(p uat_private.workflow_project,m public.uat_members,input jsonb) returns uat_private.workflow_project
language plpgsql set search_path='' as $$
declare idx int:=(p.runtime->>'current_index')::int; s jsonb:=p.runtime->'stages'->idx; cfg jsonb:=p.plan->'stages'->idx; ids jsonb:=coalesce(input->'artifact_ids','[]');
  sub jsonb; rd jsonb; slots jsonb; rid uuid:=gen_random_uuid(); round_id uuid:=gen_random_uuid(); info jsonb; x jsonb; i int:=0; now_at timestamptz:=statement_timestamp();
  review_required boolean:=coalesce((cfg->>'review_video')::boolean,false); review_id uuid; review_count int; submitted_video_count int;
begin
  if cfg->>'assignee_id'<>m.user_id::text then perform uat_private.wf_forbidden(); end if;
  if s->>'status'<>'assigned' then perform uat_private.wf_conflict(); end if;
  if jsonb_typeof(ids) is distinct from 'array' then perform uat_private.wf_invalid('artifact_ids','Supply a list of uploaded artifacts'); end if;
  if jsonb_array_length(ids)>20 or exists(select from jsonb_array_elements_text(ids) v group by v having count(*)>1) then perform uat_private.wf_invalid('artifact_ids','Use up to 20 unique artifacts'); end if;
  if exists(select from jsonb_array_elements_text(ids) v where not exists(select from uat_private.workflow_artifact a
    where a.id=uat_private.wf_uuid(v) and a.uploaded and a.owner_id=m.user_id and a.project_id=p.id and a.stage_id=uat_private.wf_uuid(cfg->>'id'))) then
    perform uat_private.wf_invalid('artifact_ids','Each file needs a verified upload belonging to this stage');
  end if;
  select count(*) filter(where a.storage_kind='lan' and a.mime_type='video/mp4'),
    min(a.id::text) filter(where a.storage_kind='lan' and a.mime_type='video/mp4')::uuid,
    count(*) filter(where a.mime_type like 'video/%')
  into review_count,review_id,submitted_video_count
  from uat_private.workflow_artifact a where a.project_id=p.id and a.stage_id=uat_private.wf_uuid(cfg->>'id') and ids ? a.id::text;
  if review_required and (review_count<>1 or submitted_video_count<>1) then
    perform uat_private.wf_invalid('review_artifact_id','Submit exactly one LAN MP4 and no other video');
  end if;
  if review_count>1 then perform uat_private.wf_invalid('review_artifact_id','Submit exactly one reviewable LAN MP4'); end if;
  if review_count=1 and not exists(select from uat_private.workflow_artifact a where a.id=review_id and a.uploaded and a.media_state='committed'
      and a.sha256_hex ~ '^[a-f0-9]{64}$' and uat_private.review_media_probe_valid(a.media_probe)) then
    perform uat_private.wf_invalid('review_artifact_id','Wait for LAN video inspection to complete');
  end if;
  if (input ? 'review_artifact_id') and uat_private.wf_uuid(input->>'review_artifact_id') is distinct from review_id then
    perform uat_private.wf_invalid('review_artifact_id','Review media does not match the submitted artifacts');
  end if;
  if review_required and uat_private.wf_uuid(input->>'review_artifact_id') is distinct from review_id then
    perform uat_private.wf_invalid('review_artifact_id','Identify the committed review video');
  end if;
  if cfg->>'submission_kind'='text' and uat_private.wf_text(input->'body') is null then perform uat_private.wf_invalid('body','Enter the submission text'); end if;
  if cfg->>'submission_kind' in ('file','link') and ids='[]' then perform uat_private.wf_invalid('artifact_ids','Upload a retained evidence file'); end if;
  if (cfg->>'submission_kind'='link' or coalesce(input->>'link','')<>'') and
    (coalesce(input->>'link','') !~* '^https?://[^/[:space:]]+[^[:space:]]*$' or length(input->>'link')>4096) then perform uat_private.wf_invalid('link','Enter an HTTP(S) reference URL'); end if;
  sub:=jsonb_build_object('id',rid,'revision',jsonb_array_length(s->'submissions')+1,'body',input->>'body','link',input->>'link','artifact_ids',ids,
    'review_artifact_id',review_id,'submitted_at',now_at,'submitted_by',m.user_id,'due_on',cfg->'work_due','baseline_due_on',p.baseline->'stages'->idx->'work_due',
    'baseline_on_time',now_at<uat_private.wf_cutoff(p.baseline->'stages'->idx->>'work_due',p.config->>'cutoff'),
    'approved_on_time',now_at<uat_private.wf_cutoff(cfg->>'work_due',p.config->>'cutoff'));
  select jsonb_agg(jsonb_build_object('id',r->'id','reviewer_id',r->'reviewer_id','original_reviewer_id',r->'reviewer_id',
    'backup_id',r->'backup_id','status','pending','decision_at',null,'reason',null) order by n) into slots from jsonb_array_elements(cfg->'reviewers') with ordinality as t(r,n);
  rd:=jsonb_build_object('id',round_id,'revision_id',rid,'status','pending','opened_at',now_at,'closed_at',null,'slots',slots);
  s:=s||jsonb_build_object('status','review','rounds',(s->'rounds')||jsonb_build_array(rd),'submissions',(s->'submissions')||jsonb_build_array(sub));
  p.runtime:=jsonb_set(p.runtime,array['stages',idx::text],s);
  update uat_private.workflow_artifact a set submitted=true where ids ? a.id::text;
  info:=jsonb_build_object('stage_id',s->'id','round_id',round_id,'revision_id',rid,'revision',sub->'revision','due_on',sub->'due_on','artifact_ids',ids,
    'review_artifact_id',review_id);
  perform uat_private.wf_event(p.id,m,'submitted',info);
  for x in select * from jsonb_array_elements(p.runtime->'extensions') loop
    if x->>'stage_id'=s->>'id' and x->>'status'='pending' then
      x:=x||jsonb_build_object('status','superseded','decided_at',now_at,'decision_by',m.user_id,'decision_reason','Stage submitted');
      p.runtime:=jsonb_set(p.runtime,array['extensions',i::text],x);
      perform uat_private.wf_event(p.id,m,'extension_superseded',info||jsonb_build_object('extension_id',x->'id','reason','Stage submitted'));
    end if; i:=i+1;
  end loop;
  return p;
end $$;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (37,'a75ecd44f7637dc79c9a5d1ea02c2641d5bf8f7750bf76c61592c2b9d605aaf1','supabase/migrations/20261130100036_production_line_036.sql','5ea238af409beecc4504beb7bee9b862a4d8f865beb78bd03500da2b135159af');
commit;
