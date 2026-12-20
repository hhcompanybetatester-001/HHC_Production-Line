-- Set hhc.pl_commit_digest locally in the deployment transaction. No shared setup credential.
create table uat_private.pl_media_worker(
 id boolean primary key default true check(id),key_digest text not null check(key_digest ~ '^[a-f0-9]{64}$'));
alter table uat_private.pl_media_worker enable row level security;
revoke all on uat_private.pl_media_worker from public,anon,authenticated,service_role;
insert into uat_private.pl_media_worker(key_digest) values(current_setting('hhc.pl_commit_digest'));
create function public.hhc_pl_media_can_upload(target_artifact uuid,expected_size bigint) returns boolean
 language plpgsql security definer set search_path='' as $check$
declare m public.uat_members:=uat_private.require_planner_tab('w');
begin
 return exists(select from uat_private.workflow_artifact a
 join uat_private.workflow_project p on p.id=a.project_id
 join hhc_admin.jd_native_access e on e.subject_id=m.user_id and e.application_id='production'
 where a.id=target_artifact and a.owner_id=m.user_id and auth.uid()=m.user_id
 and a.storage_kind='lan' and a.media_state='reserved' and a.byte_size=expected_size
 and uat_private.wf_upload(p,a.stage_id,m.user_id,m));
end $check$;
CREATE FUNCTION public.hhc_pl_media_commit(target_artifact uuid, commit_id uuid, verified_sha256_hex text, verified_byte_size bigint, probe jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a uat_private.workflow_artifact;
  worker_key text:=nullif(current_setting('request.headers',true),'')::jsonb->>'x-review-media-key';
begin
  if worker_key is null or not exists(
    select from uat_private.pl_media_worker w where w.id
      and w.key_digest=encode(extensions.digest(worker_key,'sha256'),'hex')
  ) then perform uat_private.wf_forbidden(); end if;
  if commit_id is null then perform uat_private.wf_invalid('commit_id','Supply a commit UUID'); end if;
  if verified_sha256_hex is null or verified_sha256_hex !~ '^[a-f0-9]{64}$' then perform uat_private.wf_invalid('sha256_hex','Supply the Agent SHA-256 digest'); end if;
  if not uat_private.review_media_probe_valid(probe) then
    perform uat_private.wf_invalid('media','Use MP4/H.264, optional AAC, CFR up to 120 fps, 3840×2160 and four hours');
  end if;
  select * into a from uat_private.workflow_artifact where id=target_artifact for update;
  if not found or a.storage_kind<>'lan' or auth.uid() is null or a.owner_id is distinct from auth.uid() then perform uat_private.wf_forbidden(); end if;
  if a.byte_size is distinct from verified_byte_size then
    perform uat_private.wf_invalid('artifact','Stored bytes differ from the reservation');
  end if;
  if a.media_state='committed' then
    if a.media_commit_id=commit_id and a.media_probe=probe and a.sha256_hex=verified_sha256_hex then return to_jsonb(a)-'submitted'; end if;
    perform uat_private.wf_conflict();
  end if;
  if not public.hhc_pl_media_can_upload(target_artifact,verified_byte_size) then perform uat_private.wf_forbidden(); end if;
  if a.media_state<>'reserved' then perform uat_private.wf_conflict(); end if;
  update uat_private.workflow_artifact set uploaded=true,sha256_hex=verified_sha256_hex,media_state='committed',media_commit_id=commit_id,
    media_probe=probe,media_committed_at=statement_timestamp() where id=a.id returning * into a;
  return to_jsonb(a)-'submitted';
end $function$
;
revoke all on function public.hhc_pl_media_can_upload(uuid,bigint),public.hhc_pl_media_commit(uuid,uuid,text,bigint,jsonb) from public,anon,service_role;
grant execute on function public.hhc_pl_media_can_upload(uuid,bigint),public.hhc_pl_media_commit(uuid,uuid,text,bigint,jsonb) to authenticated;
notify pgrst,'reload schema';