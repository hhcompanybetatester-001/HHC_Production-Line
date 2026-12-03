-- Additive UAT video backend. Old artifacts retain their original storage and limits.
alter table uat_private.workflow_artifact add column backend text not null default 'supabase'
  check (backend in ('supabase','drive'));
create table uat_private.workflow_footage (
  artifact_id uuid primary key references uat_private.workflow_artifact(id),
  file_id text unique,
  revision_id text,
  md5_hex text,
  session_ciphertext text,
  received_bytes bigint not null default 0 check(received_bytes>=0),
  state_version bigint not null default 0,
  lease_id uuid,
  lease_until timestamptz,
  expires_at timestamptz not null default (statement_timestamp()+interval '7 days'),
  check(file_id is null or file_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  check(session_ciphertext is null or length(session_ciphertext) between 1 and 16384)
);
alter table uat_private.workflow_footage enable row level security;
revoke all on uat_private.workflow_footage from public,anon,authenticated,service_role;

create function uat_private.wf_footage_visible(a uat_private.workflow_artifact,p uat_private.workflow_project,m public.uat_members) returns boolean
language sql immutable set search_path='' as $$
 select uat_private.wf_access(p,m) and (
   a.owner_id=m.user_id or uat_private.wf_plans(p,m) or
   (a.submitted and a.uploaded and exists (
     select from jsonb_array_elements(p.runtime->'stages') s where s->>'id'=a.stage_id::text and
       (s->>'status'='approved' or (s->>'status'='review' and exists (
         select from jsonb_array_elements(s->'rounds'->-1->'slots') slot where slot->>'reviewer_id'=m.user_id::text
       )))
   ))
 )
$$;

create function public.uat_workflow_footage_reserve(target_project uuid,target_stage uuid,artifact_id uuid,filename text,mime_type text,byte_size bigint,sha256_hex text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); p uat_private.workflow_project; a uat_private.workflow_artifact;
begin
 select * into p from uat_private.workflow_project where id=target_project for update;
 if not found or not uat_private.wf_upload(p,target_stage,m.user_id,m) then perform uat_private.wf_forbidden(); end if;
 if artifact_id is null or filename is null or length(filename) not between 1 and 255 or filename<>btrim(filename)
   or filename ~ '[[:cntrl:]/]' or strpos(filename,chr(92))>0 or filename in ('.','..') then
   perform uat_private.wf_invalid('filename','Supply an artifact UUID and a safe filename');
 end if;
 if mime_type is null or mime_type not in ('video/mp4','video/quicktime','video/webm') or byte_size is null or byte_size not between 1 and 134217728
   or sha256_hex is null or sha256_hex !~ '^[a-f0-9]{64}$' then
   perform uat_private.wf_invalid('file','Choose a video of 1 byte to 128 MiB with its SHA-256');
 end if;
 insert into uat_private.workflow_artifact(id,project_id,stage_id,owner_id,path,filename,mime_type,byte_size,sha256_hex,backend)
   values(artifact_id,p.id,target_stage,m.user_id,p.id||'/'||artifact_id,filename,mime_type,byte_size,sha256_hex,'drive') on conflict do nothing;
 select * into a from uat_private.workflow_artifact where id=artifact_id;
 if a.backend<>'drive' or a.project_id<>p.id or a.stage_id<>target_stage or a.owner_id<>m.user_id or a.filename<>filename
   or a.mime_type<>mime_type or a.byte_size<>byte_size or a.sha256_hex<>sha256_hex then perform uat_private.wf_conflict(); end if;
 insert into uat_private.workflow_footage(artifact_id) values(a.id) on conflict do nothing;
 return uat_private.wf_metadata(a,p,m);
end $$;

-- Private state crosses the Data API only with the existing server-only attestation key.
create function public.uat_workflow_footage_control(target_artifact uuid,operation text,arguments jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.uat_members; a uat_private.workflow_artifact; p uat_private.workflow_project; f uat_private.workflow_footage;
 worker_key text:=nullif(current_setting('request.headers',true),'')::jsonb->>'x-workflow-storage-key';
 requested_lease uuid; new_offset bigint; now_at timestamptz:=statement_timestamp(); verified boolean;
begin
 if worker_key is null or not exists(select from uat_private.account_setup_worker w where w.id and w.key_digest=encode(extensions.digest(worker_key,'sha256'),'hex')) then
   perform uat_private.wf_forbidden();
 end if;
 m:=uat_private.require_planner_tab('w');
 select * into a from uat_private.workflow_artifact where id=target_artifact;
 select * into p from uat_private.workflow_project where id=a.project_id for update;
 if not found or a.backend<>'drive' or not uat_private.wf_footage_visible(a,p,m) then perform uat_private.wf_forbidden(); end if;
 select * into f from uat_private.workflow_footage where artifact_id=a.id for update;
 if not found then perform uat_private.wf_forbidden(); end if;
 if operation<>'read' then
   if not uat_private.wf_upload(p,a.stage_id,a.owner_id,m) then perform uat_private.wf_forbidden(); end if;
   requested_lease:=(arguments->>'lease_id')::uuid;
   if requested_lease is null then perform uat_private.wf_invalid('lease_id','Supply an operation UUID'); end if;
   if operation='claim' then
     if f.expires_at<=now_at and not a.uploaded then perform uat_private.wf_invalid('upload','Upload reservation expired; start a new upload'); end if;
     if (arguments->>'expected_version')::bigint is distinct from f.state_version or (f.lease_id is not null and f.lease_until>now_at) then perform uat_private.wf_conflict(); end if;
     f.lease_id:=requested_lease; f.lease_until:=now_at+interval '90 seconds';
   elsif operation in ('record','release') then
     if f.lease_id is distinct from requested_lease or f.lease_until<=now_at then perform uat_private.wf_conflict(); end if;
     if operation='record' then
       new_offset:=(arguments->>'offset')::bigint;
       if new_offset is null or new_offset<f.received_bytes or new_offset>a.byte_size then perform uat_private.wf_invalid('offset','Provider offset must advance within the reserved file'); end if;
       if f.file_id is not null and f.file_id is distinct from arguments->>'file_id' then perform uat_private.wf_conflict(); end if;
       if coalesce(arguments->>'file_id','') !~ '^[A-Za-z0-9_-]{1,160}$' then perform uat_private.wf_invalid('file_id','Supply a provider file ID'); end if;
       verified:=arguments ? 'verified_sha256_hex';
       if verified and (arguments->>'verified_sha256_hex' is distinct from a.sha256_hex or (arguments->>'verified_byte_size')::bigint is distinct from a.byte_size or new_offset<>a.byte_size) then
         perform uat_private.wf_invalid('artifact','Stored bytes differ from the reservation');
       end if;
       if verified and (coalesce(arguments->>'revision_id','') !~ '^[A-Za-z0-9_-]{1,200}$' or coalesce(arguments->>'md5_hex','') !~ '^[a-f0-9]{32}$') then
         perform uat_private.wf_invalid('revision','Retain the exact verified provider revision');
       end if;
       if new_offset=a.byte_size and not verified and not a.uploaded then perform uat_private.wf_invalid('artifact','Complete uploads require verified provider metadata'); end if;
       f.file_id:=arguments->>'file_id'; f.received_bytes:=new_offset;
       f.session_ciphertext:=coalesce(arguments->>'session_ciphertext',f.session_ciphertext);
       if verified then
         if a.uploaded and (f.revision_id is distinct from arguments->>'revision_id' or f.md5_hex is distinct from arguments->>'md5_hex') then perform uat_private.wf_conflict(); end if;
         f.revision_id:=arguments->>'revision_id'; f.md5_hex:=arguments->>'md5_hex';
         update uat_private.workflow_artifact set uploaded=true where id=a.id returning * into a;
       end if;
     end if;
     f.lease_id:=null; f.lease_until:=null;
   else perform uat_private.wf_invalid('operation','Unknown footage operation'); end if;
   update uat_private.workflow_footage set file_id=f.file_id,revision_id=f.revision_id,md5_hex=f.md5_hex,session_ciphertext=f.session_ciphertext,received_bytes=f.received_bytes,
     state_version=f.state_version+1,lease_id=f.lease_id,lease_until=f.lease_until where artifact_id=a.id returning * into f;
 end if;
 return jsonb_build_object('metadata',uat_private.wf_metadata(a,p,m),'file_id',f.file_id,'revision_id',f.revision_id,'md5_hex',f.md5_hex,'session_ciphertext',f.session_ciphertext,
   'offset',f.received_bytes,'state_version',f.state_version,'lease_id',f.lease_id,'lease_until',f.lease_until,'expires_at',f.expires_at);
end $$;

-- A Drive reservation can never authorize inserting an object into the old bucket.
create or replace function public.uat_workflow_storage_allowed(bucket text,object_name text,access_mode text) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members; a uat_private.workflow_artifact; p uat_private.workflow_project;
begin
 if bucket is distinct from 'uat-workflow-artifacts' then return false; end if;
 m:=uat_private.require_planner_tab('w');
 select * into a from uat_private.workflow_artifact where path=object_name;
 if not found or a.backend<>'supabase' then return false; end if;
 select * into p from uat_private.workflow_project where id=a.project_id;
 return case access_mode when 'insert' then not a.uploaded and uat_private.wf_upload(p,a.stage_id,a.owner_id,m)
   when 'select' then uat_private.wf_artifact_visible(a,p,m) else false end;
exception when insufficient_privilege or sqlstate 'PT401' then return false;
end $$;
revoke all on function uat_private.wf_footage_visible(uat_private.workflow_artifact,uat_private.workflow_project,public.uat_members) from public,anon,authenticated,service_role;
revoke all on function public.uat_workflow_footage_reserve(uuid,uuid,uuid,text,text,bigint,text),public.uat_workflow_footage_control(uuid,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.uat_workflow_footage_reserve(uuid,uuid,uuid,text,text,bigint,text),public.uat_workflow_footage_control(uuid,text,jsonb) to authenticated;
