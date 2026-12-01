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
