begin;
create function uat_private.review_attachment_types() returns text[]
language sql immutable set search_path='' as $$
  select array['text/plain','application/pdf','image/jpeg','image/png','image/webp']
$$;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values
  ('uat-review-attachments','uat-review-attachments',false,20971520,uat_private.review_attachment_types());

create function public.uat_review_attachment_reserve(
  target_scope uuid,target_comment uuid,attachment_id uuid,filename text,mime_type text,byte_size bigint,sha256_hex text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope;
  c uat_private.review_comment; a uat_private.review_attachment; active_count integer; comment_bytes bigint; scope_bytes bigint;
begin
  select * into s from uat_private.review_scope where id=target_scope for update;
  if not found or not uat_private.review_access(s,m) or s.status not in ('pending','returned') then perform uat_private.wf_forbidden(); end if;
  select * into c from uat_private.review_comment where id=target_comment and scope_id=s.id;
  if not found or c.deleted_at is not null or c.author_id<>m.user_id then perform uat_private.wf_forbidden(); end if;
  if attachment_id is null then perform uat_private.wf_invalid('id','Supply an attachment UUID'); end if;
  if filename is null or length(filename) not between 1 and 255 or filename<>btrim(filename)
    or filename ~ '[[:cntrl:]/]' or strpos(filename,chr(92))>0 or filename in ('.','..') then
    perform uat_private.wf_invalid('filename','Supply a safe attachment filename');
  end if;
  if mime_type is null or not mime_type=any(uat_private.review_attachment_types()) then
    perform uat_private.wf_invalid('mime_type','Choose PDF, JPEG, PNG, WebP or plain text');
  end if;
  if byte_size is null or byte_size not between 1 and 20971520 then
    perform uat_private.wf_invalid('byte_size','Attachments must be 1 byte to 20 MiB');
  end if;
  if sha256_hex is null or sha256_hex !~ '^[a-f0-9]{64}$' then perform uat_private.wf_invalid('sha256_hex','Supply the SHA-256 digest'); end if;
  select * into a from uat_private.review_attachment where id=attachment_id;
  if found then
    if a.scope_id<>s.id or a.comment_id<>c.id or a.owner_id<>m.user_id or a.filename<>filename or a.mime_type<>mime_type
      or a.byte_size<>byte_size or a.sha256_hex<>sha256_hex then perform uat_private.wf_conflict(); end if;
    return to_jsonb(a);
  end if;
  select count(*)::integer,coalesce(sum(existing.byte_size),0) into active_count,comment_bytes
    from uat_private.review_attachment existing where existing.comment_id=c.id and existing.state in ('reserved','committed');
  select coalesce(sum(existing.byte_size),0) into scope_bytes from uat_private.review_attachment existing
    where existing.scope_id=s.id and existing.state in ('reserved','committed');
  if active_count>=5 then perform uat_private.wf_invalid('attachments','A comment can retain up to five attachments'); end if;
  if comment_bytes+byte_size>52428800 then perform uat_private.wf_invalid('attachments','A comment can retain up to 50 MiB'); end if;
  if scope_bytes+byte_size>524288000 then perform uat_private.wf_invalid('attachments','A review can retain up to 500 MiB'); end if;
  insert into uat_private.review_attachment(id,scope_id,comment_id,owner_id,path,filename,mime_type,byte_size,sha256_hex)
  values(attachment_id,s.id,c.id,m.user_id,s.id||'/'||attachment_id,filename,mime_type,byte_size,sha256_hex)
  returning * into a;
  return to_jsonb(a);
end $$;

create function public.uat_review_attachment_read(target_attachment uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope; a uat_private.review_attachment;
begin
  select * into a from uat_private.review_attachment where id=target_attachment;
  select * into s from uat_private.review_scope where id=a.scope_id;
  if not found or not uat_private.review_access(s,m) or (a.state<>'committed' and a.owner_id<>m.user_id) then perform uat_private.wf_forbidden(); end if;
  return to_jsonb(a);
end $$;

create function public.uat_review_attachment_complete(target_attachment uuid,verified_sha256_hex text,verified_byte_size bigint) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.uat_members:=uat_private.require_planner_tab('w'); s uat_private.review_scope; a uat_private.review_attachment;
  worker_key text:=nullif(current_setting('request.headers',true),'')::jsonb->>'x-review-media-key';
begin
  if worker_key is null or not exists(select from uat_private.account_setup_worker w where w.id
    and w.key_digest=encode(extensions.digest(worker_key,'sha256'),'hex')) then perform uat_private.wf_forbidden(); end if;
  select * into a from uat_private.review_attachment where id=target_attachment;
  select * into s from uat_private.review_scope where id=a.scope_id for update;
  select * into a from uat_private.review_attachment where id=target_attachment for update;
  if not found or not uat_private.review_access(s,m) or a.owner_id<>m.user_id or s.status not in ('pending','returned') then perform uat_private.wf_forbidden(); end if;
  if a.sha256_hex is distinct from verified_sha256_hex or a.byte_size is distinct from verified_byte_size then
    perform uat_private.wf_invalid('attachment','Stored bytes differ from the reservation');
  end if;
  if not exists(select from storage.objects where bucket_id='uat-review-attachments' and name=a.path) then
    perform uat_private.wf_invalid('attachment','Stored object is missing');
  end if;
  if a.state='committed' then return to_jsonb(a); end if;
  if a.state<>'reserved' then perform uat_private.wf_conflict(); end if;
  update uat_private.review_attachment set state='committed',committed_at=statement_timestamp() where id=a.id returning * into a;
  return to_jsonb(a);
end $$;

create function public.uat_review_attachment_storage_allowed(bucket text,object_name text,access_mode text) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare m public.uat_members; s uat_private.review_scope; a uat_private.review_attachment;
begin
  if bucket is distinct from 'uat-review-attachments' then return false; end if;
  m:=uat_private.require_planner_tab('w');
  select * into a from uat_private.review_attachment where path=object_name;
  if not found then return false; end if;
  select * into s from uat_private.review_scope where id=a.scope_id;
  if not uat_private.review_access(s,m) then return false; end if;
  return case access_mode
    when 'insert' then a.state='reserved' and a.owner_id=m.user_id and s.status in ('pending','returned')
    when 'select' then a.state='committed' or a.owner_id=m.user_id
    else false end;
exception when insufficient_privilege or sqlstate 'PT401' then return false;
end $$;

create policy uat_review_attachment_insert on storage.objects for insert to authenticated
  with check(bucket_id='uat-review-attachments' and public.uat_review_attachment_storage_allowed(bucket_id,name,'insert'));
create policy uat_review_attachment_select on storage.objects for select to authenticated
  using(bucket_id='uat-review-attachments' and public.uat_review_attachment_storage_allowed(bucket_id,name,'select'));

-- Production release uses an audited static privilege boundary.
revoke all on all functions in schema uat_private from public, anon, authenticated, service_role;
revoke all on function public.uat_review_attachment_reserve(uuid,uuid,uuid,text,text,bigint,text),
  public.uat_review_attachment_read(uuid), public.uat_review_attachment_complete(uuid,text,bigint),
  public.uat_review_attachment_storage_allowed(text,text,text)
from public, anon, authenticated, service_role;
grant execute on function public.uat_review_attachment_reserve(uuid,uuid,uuid,text,text,bigint,text),
  public.uat_review_attachment_read(uuid), public.uat_review_attachment_complete(uuid,text,bigint),
  public.uat_review_attachment_storage_allowed(text,text,text)
to authenticated;


-- Production release receipt: resolves an ambiguous connector response without replaying DDL.
insert into uat_private.production_release_phase
  (phase_order,phase_id,target,content_sha256)
values (35,'3c8c83be097ad40e6f084f7a43e1f751fcbc1a12575905cdb6a7347fe6a38852','supabase/migrations/20261130100034_production_line_034.sql','c006b5bf7201ebbbbe808fdb20849c4370380d610e18fd9c453492693bc73a12');
commit;
